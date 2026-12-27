export type LiveTabPublisherState =
  | "selecting"
  | "connecting"
  | "live"
  | "stopped"
  | "failed";

interface PublishConfig {
  url: string;
  token: string;
}

interface TabTrack extends MediaStreamTrack {
  getCaptureHandle(): { origin?: string; handle?: string } | null;
}

const tabOptions = {
  video: {
    displaySurface: "browser",
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 30, max: 30 },
  },
  audio: {
    channelCount: { ideal: 2 },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    suppressLocalAudioPlayback: false,
  },
  preferCurrentTab: false,
  selfBrowserSurface: "exclude",
  surfaceSwitching: "exclude",
  systemAudio: "exclude",
  windowAudio: "exclude",
  monitorTypeSurfaces: "exclude",
} as const;

export function supportsLiveTabPublisher(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function" &&
    "setCaptureHandleConfig" in navigator.mediaDevices &&
    typeof navigator.mediaDevices.setCaptureHandleConfig === "function" &&
    typeof RTCPeerConnection === "function" &&
    typeof RTCRtpSender !== "undefined" &&
    typeof RTCRtpSender.getCapabilities === "function" &&
    typeof RTCRtpTransceiver !== "undefined" &&
    typeof RTCRtpTransceiver.prototype.setCodecPreferences === "function"
  );
}

// Only expose our own errors. Browser exceptions and server responses may
// contain SDP, credentials or user-selected media details.
class PublishError extends Error {}

function whipURL(config: PublishConfig): URL {
  const url = new URL(config.url, location.origin);
  if (
    url.origin !== location.origin ||
    url.href !== url.origin + url.pathname ||
    !/^\/program\/[A-Za-z0-9_-]+\/whip$/.test(url.pathname) ||
    !config.token.trim() ||
    /\s/.test(config.token)
  )
    throw new PublishError("推流配置无效，请重新获取本站推流配置");
  return url;
}

function sessionURL(response: Response, endpoint: URL): URL {
  const path = response.headers.get("Location");
  if (response.status !== 201 || !path)
    throw new PublishError("未能创建推流会话，请确认没有其他设备在推流");
  const session = new URL(path, endpoint);
  const base = endpoint.href + "/";
  if (
    !session.href.startsWith(base) ||
    !/^[\w-]+$/.test(session.href.slice(base.length))
  )
    throw new PublishError("推流会话地址异常，已停止共享");
  return session;
}

function tabTracks(stream: MediaStream) {
  const video = stream.getVideoTracks()[0] as TabTrack | undefined;
  const audio = stream.getAudioTracks()[0];
  if (
    !video ||
    video.getSettings().displaySurface !== "browser" ||
    typeof video.getCaptureHandle !== "function"
  )
    throw new PublishError(
      "只能共享另一个浏览器标签页，不能共享窗口或整个屏幕",
    );
  const handle = video.getCaptureHandle();
  if (
    handle?.handle === "simplewatch-room" ||
    handle?.origin === location.origin
  )
    throw new PublishError("不能共享 SimpleWatch 页面，请选择播放节目的标签页");
  if (!audio || stream.getTracks().length !== 2)
    throw new PublishError("请选择单个节目标签页并勾选共享标签页音频");
  const channels = audio.getSettings().channelCount;
  if (channels !== undefined && channels !== 2)
    throw new PublishError("标签页未提供双声道音频，已停止共享");
  if (
    [video, audio].some(
      (track) => !track.enabled || track.readyState !== "live",
    )
  )
    throw new PublishError("标签页共享已中断，请重新选择");
  return { video, audio };
}

function sendTrack(
  pc: RTCPeerConnection,
  stream: MediaStream,
  track: MediaStreamTrack,
) {
  const video = track.kind === "video";
  const mime = video ? "video/h264" : "audio/opus";
  const codecs = RTCRtpSender.getCapabilities(track.kind)?.codecs.filter(
    (codec) => codec.mimeType.toLowerCase() === mime,
  );
  if (!codecs?.length)
    throw new PublishError("浏览器无法发送 H.264 视频或 Opus 音频");
  const tx = pc.addTransceiver(track, {
    streams: [stream],
    direction: "sendonly",
    sendEncodings: [
      video
        ? { maxBitrate: 6000000, maxFramerate: 30 }
        : { maxBitrate: 192000 },
    ],
  });
  tx.setCodecPreferences(codecs);
}

function opusFmtp(sdp: string) {
  const opus = /^a=rtpmap:(\d+) opus\/48000\/2\s*$/im.exec(sdp);
  const key = "a=fmtp:" + opus?.[1] + " ";
  const lines = sdp.split(/\r?\n/);
  const index = lines.findIndex((line) => line.startsWith(key));
  if (!opus || index < 0 || !/^a=rtpmap:\d+ H264\/90000\s*$/im.test(sdp))
    throw new PublishError("未能协商 H.264 和双声道 Opus");
  const parameters = lines[index]!.slice(key.length)
    .split(";")
    .map((p) => p.trim());
  return { lines, index, key, parameters };
}

function stereoOffer(
  offer: RTCSessionDescriptionInit,
): RTCSessionDescriptionInit {
  const { lines, index, key, parameters } = opusFmtp(offer.sdp ?? "");
  const other = parameters.filter(
    (p) => p && !/^(sprop-stereo|stereo|maxaveragebitrate)\s*=/i.test(p),
  );
  lines[index] =
    key +
    [...other, "stereo=1", "sprop-stereo=1", "maxaveragebitrate=192000"].join(
      ";",
    );
  return { type: "offer", sdp: lines.join("\r\n") };
}

function checkStereo(sdp: string, answer = false): void {
  const { parameters } = opusFmtp(sdp);
  // A max-bundle offer may put port zero on its bundle-only audio section.
  if (
    !parameters.includes("stereo=1") ||
    !parameters.includes("sprop-stereo=1") ||
    (answer && (!/^m=audio [1-9]/m.test(sdp) || !/^m=video [1-9]/m.test(sdp)))
  )
    throw new PublishError("推流未协商双声道音视频，已停止共享");
}

const requestPolicy = {
  mode: "same-origin",
  credentials: "omit",
  redirect: "error",
  referrerPolicy: "no-referrer",
  cache: "no-store",
} as const;

/** Single-use. Call start directly in a click handler, never from an effect. */
export class LiveTabPublisher {
  private started = false;
  private readonly lifetime = new AbortController();
  private deadline?: ReturnType<typeof setTimeout>;
  private tracks: MediaStreamTrack[] = [];
  private peer: RTCPeerConnection | null = null;
  private session: URL | null = null;
  private bearer = "";

  constructor(
    private readonly authorize: (signal: AbortSignal) => Promise<PublishConfig>,
    private readonly report: (
      state: LiveTabPublisherState,
      message?: string,
    ) => void,
  ) {}

  async start(): Promise<void> {
    const { signal } = this.lifetime;
    if (this.started || signal.aborted) return;
    this.started = true;
    try {
      // A pending native picker cannot be dismissed programmatically. Let
      // stop() settle the caller, and still dispose any late tracks or 201.
      const stopped = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      await Promise.race([this.publish(), stopped]);
    } catch (error) {
      this.finish(
        error instanceof PublishError
          ? error.message
          : "无法建立标签页推流，请检查网络与浏览器支持",
      );
    }
  }

  stop(): void {
    this.finish();
  }

  private finish(error?: string): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    clearTimeout(this.deadline);
    for (const track of this.tracks) track.stop();
    this.tracks = [];
    this.peer?.close();
    this.peer = null;
    this.deleteSession();
    if (error) this.report("failed", error);
    else this.report("stopped");
  }

  private deleteSession(): void {
    if (!this.session) return;
    const session = this.session;
    this.session = null;
    void fetch(session.href, {
      ...requestPolicy,
      method: "DELETE",
      keepalive: true,
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + this.bearer },
    }).catch(() => undefined);
  }

  private async publish(): Promise<void> {
    if (!supportsLiveTabPublisher())
      throw new PublishError("请使用支持标签页共享的桌面版 Edge 或 Chrome");
    if (navigator.userActivation && !navigator.userActivation.isActive)
      throw new PublishError("请点击共享按钮后选择节目标签页");
    const { signal } = this.lifetime;
    this.report("selecting");
    if (signal.aborted) return;
    this.deadline = setTimeout(
      () => this.finish("选择标签页超时，请重试"),
      90000,
    );
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia(tabOptions);
    } catch (error) {
      if (
        error instanceof Error &&
        ["NotAllowedError", "AbortError"].includes(error.name)
      )
        throw new PublishError("已取消共享或未授权，请点击后重新选择标签页");
      throw new PublishError("无法获取标签页，请检查浏览器共享权限");
    }
    if (signal.aborted) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    this.tracks = stream.getTracks();
    const { video, audio } = tabTracks(stream);
    const changed = () =>
      this.finish("共享内容已切换或中断，请重新选择节目标签页");
    video.addEventListener("capturehandlechange", changed, { signal });
    stream.addEventListener("removetrack", changed, { signal });
    stream.addEventListener(
      "addtrack",
      (event) => {
        event.track.stop();
        changed();
      },
      { signal },
    );
    for (const track of this.tracks) {
      track.addEventListener("ended", () => this.stop(), { signal });
      track.addEventListener("mute", changed, { signal });
    }
    clearTimeout(this.deadline);
    this.deadline = setTimeout(
      () => this.finish("推流连接超时，已停止共享"),
      30000,
    );
    this.report("connecting");
    if (signal.aborted) return;
    video.contentHint = "motion";
    const pc = new RTCPeerConnection({
      iceServers: [],
      bundlePolicy: "max-bundle",
    });
    this.peer = pc;
    pc.addEventListener(
      "connectionstatechange",
      () => {
        if (["failed", "disconnected", "closed"].includes(pc.connectionState))
          this.finish("推流连接已断开，已停止共享");
      },
      { signal },
    );
    sendTrack(pc, stream, video);
    sendTrack(pc, stream, audio);
    await pc.setLocalDescription(stereoOffer(await pc.createOffer()));
    await this.waitFor(
      pc,
      "icegatheringstatechange",
      () => pc.iceGatheringState === "complete",
    );
    if (signal.aborted) return;
    const offer = pc.localDescription?.sdp ?? "";
    checkStereo(offer);
    // Obtain a one-use room grant only after capture checks, never the
    // long-lived credential shown to OBS. A picker may outlive its room.
    let config: PublishConfig;
    try {
      config = await this.authorize(signal);
    } catch {
      throw new PublishError(
        "推流授权未通过，请确认当前房间仍在直播模式且没有其他推流。",
      );
    }
    if (signal.aborted) return;
    tabTracks(stream);
    const endpoint = whipURL(config);
    this.bearer = config.token;
    await this.exchange(pc, endpoint, offer);
    if (signal.aborted) return;
    await this.waitFor(
      pc,
      "connectionstatechange",
      () => pc.connectionState === "connected",
    );
    if (signal.aborted) return;
    tabTracks(stream);
    if (audio.muted || video.muted)
      throw new PublishError("标签页的画面或音频不可用，请重新选择");
    clearTimeout(this.deadline);
    this.report("live");
  }

  private async exchange(pc: RTCPeerConnection, endpoint: URL, offer: string) {
    // Keep the POST alive briefly on stop to recover the resource URL and
    // DELETE a late session. The tracks and peer are stopped independently.
    const response = await fetch(endpoint.href, {
      ...requestPolicy,
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.bearer,
        "Content-Type": "application/sdp",
      },
      body: offer,
      signal: AbortSignal.timeout(12000),
    });
    this.session = sessionURL(response, endpoint);
    if (this.lifetime.signal.aborted) {
      this.deleteSession();
      return;
    }
    const answer = await response.text();
    if (this.lifetime.signal.aborted) return;
    checkStereo(answer, true);
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
  }

  private waitFor(
    pc: RTCPeerConnection,
    event: string,
    ready: () => boolean,
  ): Promise<void> {
    const { signal } = this.lifetime;
    if (signal.aborted || ready()) return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (!signal.aborted && !ready()) return;
        signal.removeEventListener("abort", check);
        pc.removeEventListener(event, check);
        resolve();
      };
      signal.addEventListener("abort", check);
      pc.addEventListener(event, check);
    });
  }
}
