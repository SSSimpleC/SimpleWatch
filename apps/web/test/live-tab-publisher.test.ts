import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LiveTabPublisher,
  supportsLiveTabPublisher,
  type LiveTabPublisherState,
} from "../src/live-tab-publisher.js";

const origin = "http://127.0.0.1:9090";
const path = "/program/test-room/whip";
const endpoint = origin + path;
const token = "test-secret";
const resource = path + "/abc-123";
const offer = [
  "v=0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=rtpmap:96 H264/90000",
  "m=audio 0 UDP/TLS/RTP/SAVPF 111",
  "a=bundle-only",
  "a=rtpmap:111 opus/48000/2",
  "a=fmtp:111 useinbandfec=1;stereo=0;sprop-stereo=0;maxaveragebitrate=32000",
  "",
].join("\r\n");
const answer = offer
  .replace("m=audio 0", "m=audio 9")
  .replaceAll("stereo=0", "stereo=1");
function created(body = answer, url = resource) {
  return new Response(body, { status: 201, headers: { Location: url } });
}

class Track extends EventTarget {
  enabled = true;
  muted = false;
  readyState = "live";
  settings: MediaTrackSettings;
  handle: { handle?: string; origin?: string } | null = null;
  constructor(readonly kind: string) {
    super();
    this.settings =
      kind === "video" ? { displaySurface: "browser" } : { channelCount: 2 };
  }
  getSettings() {
    return this.settings;
  }
  getCaptureHandle() {
    return this.handle;
  }
  stop = vi.fn();
}

class Peer extends EventTarget {
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription: RTCSessionDescriptionInit | null = null;
  codec = vi.fn();
  addTransceiver = vi.fn((_track: Track, _options: RTCRtpTransceiverInit) => {
    void _track;
    void _options;
    return { setCodecPreferences: this.codec };
  });
  createOffer = vi.fn(() => Promise.resolve({ type: "offer", sdp: offer }));
  setLocalDescription = vi.fn((desc: RTCSessionDescriptionInit) => {
    this.localDescription = desc;
    return Promise.resolve();
  });
  setRemoteDescription = vi.fn(() => Promise.resolve());
  close = vi.fn();
}

function setup(url = endpoint) {
  const video = new Track("video");
  const audio = new Track("audio");
  const tracks = [video, audio];
  const stream = Object.assign(new EventTarget(), {
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
    getTracks: () => tracks.slice(),
  });
  const mediaDevices = {
    getDisplayMedia: vi.fn(() => Promise.resolve(stream)),
    setCaptureHandleConfig: vi.fn(),
    getUserMedia: vi.fn(),
  };
  const peer = new Peer();
  const fetch = vi.fn((_url: string, init: RequestInit) =>
    init.method === "POST"
      ? Promise.resolve(created())
      : Promise.resolve(new Response(null, { status: 204 })),
  );
  const report =
    vi.fn<(state: LiveTabPublisherState, message?: string) => void>();
  vi.stubGlobal("location", { origin });
  vi.stubGlobal("navigator", { mediaDevices });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      constructor() {
        return peer;
      }
    },
  );
  vi.stubGlobal("RTCRtpSender", {
    getCapabilities: () => ({
      codecs: ["video/VP8", "video/H264", "audio/opus", "audio/PCMA"].map(
        (mimeType) => ({ mimeType }),
      ),
    }),
  });
  vi.stubGlobal("RTCRtpTransceiver", {
    prototype: { setCodecPreferences: vi.fn() },
  });
  const authorize = vi.fn((_signal: AbortSignal) => {
    void _signal;
    return Promise.resolve({ url, token });
  });
  const publisher = new LiveTabPublisher(authorize, report);
  return {
    authorize,
    video,
    audio,
    tracks,
    stream,
    mediaDevices,
    peer,
    fetch,
    report,
    publisher,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("tab-only WHIP", () => {
  it("discards a late room grant after a seat or mode change", async () => {
    const t = setup();
    let grant!: (value: { url: string; token: string }) => void;
    t.authorize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    const ready = t.publisher.start();
    await vi.waitFor(() => expect(t.authorize).toHaveBeenCalledOnce());
    t.publisher.stop();
    expect(t.authorize.mock.calls[0]?.[0].aborted).toBe(true);
    grant({ url: endpoint, token });
    await ready;
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.video.stop).toHaveBeenCalledOnce();
    expect(t.audio.stop).toHaveBeenCalledOnce();
  });

  it("does not post an offer if server authorization fails or the selected tab changes", async () => {
    const t = setup();
    t.authorize.mockRejectedValueOnce(new Error("not for display " + token));
    await t.publisher.start();
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.report).toHaveBeenLastCalledWith(
      "failed",
      expect.stringContaining("推流授权未通过"),
    );
    expect(JSON.stringify(t.report.mock.calls)).not.toContain(token);
    const changed = setup();
    changed.authorize.mockImplementationOnce(() => {
      changed.video.handle = { handle: "simplewatch-room" };
      return Promise.resolve({ url: endpoint, token });
    });
    await changed.publisher.start();
    expect(changed.fetch).not.toHaveBeenCalled();
    expect(changed.video.stop).toHaveBeenCalledOnce();
  });

  it("refuses to open the picker without a user gesture", async () => {
    const t = setup();
    vi.stubGlobal("navigator", {
      mediaDevices: t.mediaDevices,
      userActivation: { isActive: false },
    });
    await t.publisher.start();
    expect(t.report).toHaveBeenLastCalledWith(
      "failed",
      expect.stringContaining("点击"),
    );
    expect(t.mediaDevices.getDisplayMedia).not.toHaveBeenCalled();
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it("does not report live if tab audio never becomes available", async () => {
    const t = setup();
    t.audio.muted = true;
    await t.publisher.start();
    expect(t.report).toHaveBeenLastCalledWith(
      "failed",
      expect.stringContaining("音频"),
    );
    expect(t.audio.stop).toHaveBeenCalledOnce();
    expect(t.video.stop).toHaveBeenCalledOnce();
    expect(t.fetch.mock.calls.at(-1)?.[1].method).toBe("DELETE");
  });

  it("opens the picker synchronously, sends only tab tracks with H264 + stereo Opus and deletes once", async () => {
    const { publisher, mediaDevices, video, audio, peer, fetch, report } =
      setup();
    expect(supportsLiveTabPublisher()).toBe(true);
    const ready = publisher.start();
    expect(mediaDevices.getDisplayMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        selfBrowserSurface: "exclude",
        monitorTypeSurfaces: "exclude",
        surfaceSwitching: "exclude",
        systemAudio: "exclude",
        windowAudio: "exclude",
      }),
    );
    await ready;
    await publisher.start();
    expect(mediaDevices.getDisplayMedia).toHaveBeenCalledOnce();
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(peer.addTransceiver.mock.calls.map(([track]) => track)).toEqual([
      video,
      audio,
    ]);
    expect(peer.addTransceiver.mock.calls[1]?.[1]).toMatchObject({
      direction: "sendonly",
      sendEncodings: [{ maxBitrate: 192000 }],
    });
    expect(peer.codec.mock.calls).toEqual([
      [[{ mimeType: "video/H264" }]],
      [[{ mimeType: "audio/opus" }]],
    ]);
    expect(report.mock.calls).toEqual([
      ["selecting"],
      ["connecting"],
      ["live"],
    ]);
    publisher.stop();
    publisher.stop();
    expect(audio.stop).toHaveBeenCalledOnce();
    expect(video.stop).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(report).toHaveBeenLastCalledWith("stopped");
    expect(fetch.mock.calls.map(([url, req]) => [url, req.method])).toEqual([
      [endpoint, "POST"],
      [origin + resource, "DELETE"],
    ]);
    expect(fetch.mock.calls[0]?.[1].body).toContain(
      "a=fmtp:111 useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000\r\n",
    );
    for (const [, request] of fetch.mock.calls) {
      expect(request).toMatchObject({
        mode: "same-origin",
        redirect: "error",
        credentials: "omit",
        headers: { Authorization: "Bearer " + token },
      });
    }
  });

  it.each([
    "monitor",
    "window",
    "unknown",
    "missing audio",
    "mono",
    "extra",
    "same origin",
    "same handle",
    "missing identity API",
  ])("rejects %s before creating any request", async (kind) => {
    const t = setup();
    switch (kind) {
      case "missing audio":
        t.tracks.pop();
        break;
      case "mono":
        t.audio.settings.channelCount = 1;
        break;
      case "extra":
        t.tracks.push(new Track("audio"));
        break;
      case "same origin":
        t.video.handle = { origin };
        break;
      case "same handle":
        t.video.handle = { handle: "simplewatch-room" };
        break;
      case "missing identity API":
        Object.defineProperty(t.video, "getCaptureHandle", {
          value: undefined,
        });
        break;
      default:
        t.video.settings.displaySurface = kind;
    }
    await t.publisher.start();
    expect(t.report).toHaveBeenLastCalledWith("failed", expect.any(String));
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.authorize).not.toHaveBeenCalled();
    for (const track of t.tracks) expect(track.stop).toHaveBeenCalledOnce();
  });

  it.each([
    "https://other.test" + path,
    origin + "/other",
    endpoint + "?token=a",
    "http://a@127.0.0.1:9090" + path,
  ])(
    "rejects a bad grant endpoint %s before sending any media",
    async (url) => {
      const t = setup(url);
      await t.publisher.start();
      expect(t.fetch).not.toHaveBeenCalled();
      expect(t.video.stop).toHaveBeenCalledOnce();
      expect(t.report).toHaveBeenLastCalledWith("failed", expect.any(String));
    },
  );

  it.each([
    "https://other.test" + resource,
    "/program/another/whip/abc",
    "/api/user",
    resource + "?data",
    resource + "/more",
    resource + "%2F..",
    "",
  ])(
    "never sends a DELETE or token to unsafe Location %s",
    async (location) => {
      const t = setup();
      t.fetch.mockResolvedValueOnce(created(answer, location));
      await t.publisher.start();
      expect(t.fetch).toHaveBeenCalledOnce();
      expect(t.report).toHaveBeenLastCalledWith("failed", expect.any(String));
      expect(t.peer.setRemoteDescription).not.toHaveBeenCalled();
      expect(t.peer.close).toHaveBeenCalledOnce();
      expect(t.audio.stop).toHaveBeenCalledOnce();
      expect(t.video.stop).toHaveBeenCalledOnce();
    },
  );

  it("keeps browser errors out of UI and never retries automatically", async () => {
    const t = setup();
    t.fetch.mockRejectedValueOnce(new Error(token));
    await t.publisher.start();
    expect(t.report).toHaveBeenLastCalledWith("failed", expect.any(String));
    expect(JSON.stringify(t.report.mock.calls)).not.toContain(token);
    expect(t.fetch).toHaveBeenCalledOnce();
    expect(t.audio.stop).toHaveBeenCalledOnce();
  });

  it.each([
    answer.replace("stereo=1", "stereo=0"),
    answer.replace("H264", "VP8"),
    answer.replace("m=video 9", "m=video 0"),
  ])("deletes the session on rejected codec or media", async (sdp) => {
    const t = setup();
    t.fetch.mockResolvedValueOnce(created(sdp));
    await t.publisher.start();
    expect(t.report).toHaveBeenLastCalledWith("failed", expect.any(String));
    expect(t.peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(t.fetch.mock.calls.at(-1)?.[1].method).toBe("DELETE");
    expect(t.peer.close).toHaveBeenCalledOnce();
  });

  it.each([
    "capturehandlechange",
    "mute",
    "ended",
    "removetrack",
    "disconnected",
  ])("immediately releases a live stream on %s", async (event) => {
    const t = setup();
    await t.publisher.start();
    if (event === "disconnected") {
      t.peer.connectionState = event;
      t.peer.dispatchEvent(new Event("connectionstatechange"));
    } else if (event === "removetrack") {
      t.tracks.shift();
      t.stream.dispatchEvent(new Event(event));
    } else t.video.dispatchEvent(new Event(event));
    expect(t.peer.close).toHaveBeenCalledOnce();
    expect(t.audio.stop).toHaveBeenCalledOnce();
    expect(t.video.stop).toHaveBeenCalledOnce();
    expect(t.fetch.mock.calls.at(-1)?.[1].method).toBe("DELETE");
  });
  it("stops a late picker without ever creating a session", async () => {
    const t = setup();
    const pending = t.publisher.start();
    t.publisher.stop();
    await pending;
    expect(t.audio.stop).toHaveBeenCalledOnce();
    expect(t.video.stop).toHaveBeenCalledOnce();
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.report.mock.calls).toEqual([["selecting"], ["stopped"]]);
  });

  it("reclaims a late 201 after immediate stop without starting playback", async () => {
    const t = setup();
    let createdLater!: (response: Response) => void;
    t.fetch.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        createdLater = resolve;
      }),
    );
    const pending = t.publisher.start();
    await vi.waitFor(() => expect(t.fetch).toHaveBeenCalledOnce());
    t.publisher.stop();
    await pending;
    expect(t.peer.close).toHaveBeenCalledOnce();
    expect(t.video.stop).toHaveBeenCalledOnce();
    createdLater(created());
    await vi.waitFor(() => expect(t.fetch).toHaveBeenCalledTimes(2));
    expect(t.fetch.mock.calls.at(-1)?.[1].method).toBe("DELETE");
    expect(t.peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(t.report).toHaveBeenLastCalledWith("stopped");
  });

  it.each(["ice", "connection"])(
    "times out at %s and releases tracks and any created session",
    async (stage) => {
      vi.useFakeTimers();
      const t = setup();
      if (stage === "ice") t.peer.iceGatheringState = "gathering";
      else t.peer.connectionState = "connecting";
      const pending = t.publisher.start();
      await vi.advanceTimersByTimeAsync(31000);
      await pending;
      expect(t.video.stop).toHaveBeenCalledOnce();
      expect(t.audio.stop).toHaveBeenCalledOnce();
      expect(t.peer.close).toHaveBeenCalledOnce();
      expect(t.report).toHaveBeenLastCalledWith(
        "failed",
        expect.stringContaining("超时"),
      );
      if (stage === "ice") expect(t.fetch).not.toHaveBeenCalled();
      else expect(t.fetch.mock.calls.at(-1)?.[1].method).toBe("DELETE");
    },
  );
});
