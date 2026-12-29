import { connections, expectChannelSize, participants } from "./channel.js";
import { logoutFixtureSession, stopFixturePageActivity } from "./cleanup.js";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { installStableMicrophones } from "./capture-fixture.js";
import {
  closeVoiceSettings,
  enableVoiceOutput,
  expectRemoteLevel,
  expectVoiceJoined,
  leaveChannel,
  memberButton,
  openVoiceSettings,
  voiceDock,
  voiceStatus,
} from "./voice-ui.js";

const mediaId = "d8b0483b-b1d2-49d4-8f3b-f16341734bd4";
const viewers = ["Simple", "FJ233", "Conflict", "Fpliy", "Lorrence"];
const seats = ["Host", ...viewers];
interface CaptureObservation {
  calls: number;
  tracks: MediaStreamTrack[];
}
type InstrumentedWindow = Window & {
  voiceCaptureObservation: CaptureObservation;
  voicePeerObservations: RTCPeerConnection[];
  voiceContextObservations: AudioContext[];
  voiceAnalyserObservations: AnalyserNode[];
  voiceFixtureContextObservations: AudioContext[];
  voiceNativeAudioContext: typeof AudioContext;
};
interface SustainedPlaybackSample {
  renderedFrames: number;
  lastMediaTime: number;
  maximumFrameGapMs: number;
  remoteNonzeroTicks: Record<string, number>;
  remotePeaks: Record<string, number>;
}
type SustainedPlaybackWindow = Window & {
  voiceSustainedProbe?: {
    sample: SustainedPlaybackSample;
    stop(): void;
  };
};

test("actual browser DSP preserves gain, stereo separation and soft overload protection", async ({
  page,
}) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const moduleUrl = "/__test/voice-audio-gate.js";
    const harness = (await import(moduleUrl)) as {
      renderGain(input: {
        direction: string;
        volume: number;
        master?: number;
        channels?: number;
        voices?: number;
        amplitude?: number;
      }): Promise<{
        channels: Array<{ rms: number; peak: number; frequency: number }>;
      }>;
    };
    const receive = [];
    for (const volume of [0, 50, 100, 500])
      receive.push(await harness.renderGain({ direction: "receive", volume }));
    const send = [];
    for (const volume of [0, 100, 200])
      send.push(await harness.renderGain({ direction: "send", volume }));
    return {
      receive,
      send,
      stereo: await harness.renderGain({
        direction: "send",
        volume: 100,
        channels: 2,
      }),
      combined: await harness.renderGain({
        direction: "receive",
        volume: 200,
        master: 50,
      }),
      overload: await harness.renderGain({
        direction: "receive",
        volume: 500,
        voices: 4,
        amplitude: 0.2,
      }),
    };
  });
  const rms = (value: { channels: Array<{ rms: number }> } | undefined) =>
    value?.channels[0]?.rms ?? Number.NaN;
  expect(rms(result.receive[0])).toBe(0);
  expect(rms(result.send[0])).toBe(0);
  expect(rms(result.receive[1]) / rms(result.receive[2])).toBeCloseTo(0.5, 2);
  expect(rms(result.receive[3]) / rms(result.receive[2])).toBeCloseTo(5, 2);
  expect(rms(result.send[2]) / rms(result.send[1])).toBeCloseTo(2, 2);
  expect(rms(result.combined) / rms(result.receive[2])).toBeCloseTo(1, 2);
  expect(result.stereo.channels[0]?.frequency).toBeGreaterThan(325);
  expect(result.stereo.channels[0]?.frequency).toBeLessThan(335);
  expect(result.stereo.channels[1]?.frequency).toBeGreaterThan(545);
  expect(result.stereo.channels[1]?.frequency).toBeLessThan(555);
  expect(result.overload.channels[0]?.peak).toBeLessThan(2);
});

async function client(
  browser: Browser,
  viewport?: { width: number; height: number },
) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    ...(viewport ? { viewport } : {}),
  });
  await context.addInitScript(() => {
    const state: CaptureObservation = { calls: 0, tracks: [] };
    (window as unknown as InstrumentedWindow).voiceCaptureObservation = state;
    const peers: RTCPeerConnection[] = [];
    (window as unknown as InstrumentedWindow).voicePeerObservations = peers;
    const NativePeer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeer {
      constructor(configuration?: RTCConfiguration) {
        super(configuration);
        peers.push(this);
      }
    };
    const contexts: AudioContext[] = [];
    const analysers: AnalyserNode[] = [];
    (window as unknown as InstrumentedWindow).voiceAnalyserObservations =
      analysers;
    (window as unknown as InstrumentedWindow).voiceContextObservations =
      contexts;
    const NativeContext = window.AudioContext;
    (window as unknown as InstrumentedWindow).voiceNativeAudioContext =
      NativeContext;
    (window as unknown as InstrumentedWindow).voiceFixtureContextObservations =
      [];
    window.AudioContext = class extends NativeContext {
      constructor(options?: AudioContextOptions) {
        super(options);
        contexts.push(this);
      }
      override createAnalyser() {
        const analyser = super.createAnalyser();
        analysers.push(analyser);
        return analyser;
      }
    };
    const capture = navigator.mediaDevices.getUserMedia.bind(
      navigator.mediaDevices,
    );
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      state.calls += 1;
      const stream = await capture(constraints);
      for (const track of stream.getTracks())
        if (!state.tracks.includes(track)) state.tracks.push(track);
      return stream;
    };
  });
  const page = await context.newPage();
  return { context, page };
}

async function login(page: Page, username: string) {
  await page.goto("/");
  await page.getByLabel("账户名称").fill(username);
  await page
    .getByLabel("账户密码")
    .fill(
      username === "Host"
        ? "player-host-test-password-24-characters"
        : "player-viewer-test-password-24-characters",
    );
  await page.getByRole("button", { name: /进入放映室/ }).click();
}

async function createRoom(page: Page): Promise<string> {
  await login(page, "Host");
  await expect(
    page.getByRole("heading", { name: "放映控制", exact: true }),
  ).toBeVisible();
  const close = page.getByRole("button", { name: "强制关闭房间" });
  const create = page.getByRole("button", { name: /开启放映室/ });
  await expect(create.or(close)).toBeVisible();
  if (await close.isVisible()) {
    await close.click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "关闭放映室", exact: true })
      .click();
    await expect(create).toBeVisible();
  }
  await create.click();
  await page.getByRole("button", { name: "进入主持房间" }).click();
  await expect(page).toHaveURL(/\/room\//);
  const roomId = new URL(page.url()).pathname.split("/").at(-1);
  if (!roomId) throw new Error("Missing test room");
  await expectVoiceJoined(page);
  return roomId;
}

async function closeRoom(page: Page) {
  const close = page.getByRole("button", { name: "关闭房间", exact: true });
  if (await close.isVisible()) {
    await close.click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "关闭放映室", exact: true })
      .click();
    await expect(page).toHaveURL(/\/admin$/);
  }
}

async function disposeClient(context: BrowserContext) {
  // Closing a tab does not log out its account or remove its lobby queue entry.
  // Revoke these isolated test sessions so the next test cannot inherit seats.
  try {
    await stopFixturePageActivity([context]);
    await logoutFixtureSession(context);
  } finally {
    await context.close();
  }
}

async function captureCount(page: Page) {
  return page.evaluate(
    () =>
      (window as unknown as InstrumentedWindow).voiceCaptureObservation.calls,
  );
}
async function liveCaptureCount(page: Page) {
  return page.evaluate(
    () =>
      (
        window as unknown as InstrumentedWindow
      ).voiceCaptureObservation.tracks.filter(
        (track) => track.readyState === "live",
      ).length,
  );
}

async function audioEvidence(page: Page) {
  return page.evaluate(async () => {
    let receivedBytes = 0;
    let sentBytes = 0;
    let audioReceivers = 0;
    let cap96k = false;
    let incomingEnergy: number | null = null;
    let sourceEnergy = 0;
    for (const peer of (window as unknown as InstrumentedWindow)
      .voicePeerObservations) {
      if (peer.connectionState === "closed") continue;
      for (const sender of peer.getSenders()) {
        if (sender.track?.kind === "audio") {
          cap96k ||= sender
            .getParameters()
            .encodings.some((encoding) => encoding.maxBitrate === 96_000);
        }
      }
      // Return only the encoding limit, never raw SDP, ICE or credentials.
      cap96k ||= /maxaveragebitrate=96000(?:;|\r?\n)/.test(
        peer.localDescription?.sdp ?? "",
      );
      const stats = await peer.getStats();
      stats.forEach((raw) => {
        const row = raw as {
          kind?: string;
          mediaType?: string;
          type: string;
          bytesReceived?: number;
          bytesSent?: number;
          totalAudioEnergy?: number;
        };
        if (row.kind !== "audio" && row.mediaType !== "audio") return;
        if (row.type === "inbound-rtp") {
          receivedBytes += Number(row.bytesReceived ?? 0);
          // LiveKit preallocates receive transceivers; only count real RTP media.
          if ((row.bytesReceived ?? 0) > 0) audioReceivers += 1;
        }
        if (row.type === "outbound-rtp")
          sentBytes += Number(row.bytesSent ?? 0);
        if (
          row.type === "inbound-rtp" &&
          typeof row.totalAudioEnergy === "number"
        )
          incomingEnergy = (incomingEnergy ?? 0) + row.totalAudioEnergy;
        if (row.type === "media-source")
          sourceEnergy += row.totalAudioEnergy ?? 0;
      });
    }
    return {
      receivedBytes,
      sentBytes,
      audioReceivers,
      cap96k,
      incomingEnergy,
      sourceEnergy,
      receivers: (window as unknown as InstrumentedWindow).voicePeerObservations
        .flatMap((peer) => peer.getReceivers())
        .filter((receiver) => receiver.track.kind === "audio")
        .map((receiver) => ({
          ready: receiver.track.readyState,
          enabled: receiver.track.enabled,
          muted: receiver.track.muted,
        })),
      captures: (
        window as unknown as InstrumentedWindow
      ).voiceCaptureObservation.tracks.map((track) => ({
        ready: track.readyState,
        enabled: track.enabled,
        muted: track.muted,
        channels: track.getSettings().channelCount ?? null,
      })),
      contexts: (
        window as unknown as InstrumentedWindow
      ).voiceContextObservations.map((context) => ({
        state: context.state,
        time: context.currentTime,
      })),
      levels: [
        ...document.querySelectorAll<HTMLElement>(".seat-list .voice-avatar"),
      ].map((avatar) =>
        Number(avatar.style.getPropertyValue("--person-energy")),
      ),
      analyserRms: (
        window as unknown as InstrumentedWindow
      ).voiceAnalyserObservations.map((analyser) => {
        const values = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(values);
        return Math.sqrt(
          values.reduce((total, value) => total + value * value, 0) /
            values.length,
        );
      }),
      activePeers: (
        window as unknown as InstrumentedWindow
      ).voicePeerObservations.filter(
        (peer) => peer.connectionState !== "closed",
      ).length,
      activeContexts: (
        window as unknown as InstrumentedWindow
      ).voiceContextObservations.filter((context) => context.state !== "closed")
        .length,
      activeFixtureContexts: (
        window as unknown as InstrumentedWindow
      ).voiceFixtureContextObservations.filter(
        (context) => context.state !== "closed",
      ).length,
      bridges: [
        ...document.querySelectorAll<HTMLAudioElement>(
          'audio[data-simplewatch-voice="playout-bridge"]',
        ),
      ].map((audio) => ({
        muted: audio.muted,
        volume: audio.volume,
        paused: audio.paused,
        readyState: audio.readyState,
        currentTime: audio.currentTime,
        error: audio.error?.code ?? null,
        trackCount:
          audio.srcObject instanceof MediaStream
            ? audio.srcObject.getAudioTracks().length
            : 0,
        matchesReceiver:
          audio.srcObject instanceof MediaStream &&
          audio.srcObject
            .getAudioTracks()
            .every((track) =>
              (
                window as unknown as InstrumentedWindow
              ).voicePeerObservations.some((peer) =>
                peer
                  .getReceivers()
                  .some((receiver) => receiver.track === track),
              ),
            ),
      })),
    };
  });
}

async function microphoneDeviceEvidence(page: Page) {
  return page.evaluate(async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const concrete = (id: string | undefined) =>
      Boolean(id && id !== "default" && id !== "communications");
    const idType = (id: string | undefined) =>
      !id ? "missing" : concrete(id) ? "concrete" : id;
    return {
      visibility: document.visibilityState,
      focused: document.hasFocus(),
      captureCalls: (window as unknown as InstrumentedWindow)
        .voiceCaptureObservation.calls,
      selectedInputAvailable: devices.some(
        (device) =>
          device.kind === "audioinput" &&
          device.deviceId ===
            document.querySelector<HTMLSelectElement>(
              '.voice-options select[id$="-input"]',
            )?.value,
      ),
      tracks: (
        window as unknown as InstrumentedWindow
      ).voiceCaptureObservation.tracks.map((track) => {
        const settings = track.getSettings();
        return {
          ready: track.readyState,
          enabled: track.enabled,
          muted: track.muted,
          idType: idType(settings.deviceId),
          hasGroup: Boolean(settings.groupId),
          concreteGroupMatchCount: settings.groupId
            ? devices.filter(
                (device) =>
                  device.kind === "audioinput" &&
                  device.groupId === settings.groupId &&
                  concrete(device.deviceId),
              ).length
            : 0,
        };
      }),
      inputs: devices
        .filter((device) => device.kind === "audioinput")
        .map((device) => ({
          idType: idType(device.deviceId),
          hasGroup: Boolean(device.groupId),
        })),
    };
  });
}

async function expectSilentDecoderBridges(page: Page, count: number) {
  const elements = page.locator("audio");
  await expect(elements).toHaveCount(count);
  expect(
    await elements.evaluateAll((values) =>
      values.every((value) => {
        const audio = value as HTMLAudioElement;
        return (
          audio.dataset.simplewatchVoice === "playout-bridge" &&
          audio.muted &&
          audio.defaultMuted &&
          audio.volume === 0 &&
          audio.hidden &&
          audio.srcObject instanceof MediaStream
        );
      }),
    ),
  ).toBe(true);
}

async function observeSustainedPlayback(page: Page): Promise<void> {
  await page.evaluate(() => {
    const target = window as SustainedPlaybackWindow;
    target.voiceSustainedProbe?.stop();
    const video = document.querySelector("video");
    if (!video || !video.requestVideoFrameCallback)
      throw new Error("Real rendered-frame observation unavailable");
    const sample: SustainedPlaybackSample = {
      renderedFrames: 0,
      lastMediaTime: 0,
      maximumFrameGapMs: 0,
      remoteNonzeroTicks: {},
      remotePeaks: {},
    };
    let lastFrameAt: number | null = null;
    let frameHandle = 0;
    let stopped = false;
    const onFrame: VideoFrameRequestCallback = (now, metadata) => {
      if (stopped) return;
      sample.renderedFrames += 1;
      sample.lastMediaTime = metadata.mediaTime;
      if (lastFrameAt !== null)
        sample.maximumFrameGapMs = Math.max(
          sample.maximumFrameGapMs,
          now - lastFrameAt,
        );
      lastFrameAt = now;
      frameHandle = video.requestVideoFrameCallback(onFrame);
    };
    frameHandle = video.requestVideoFrameCallback(onFrame);
    const timer = window.setInterval(() => {
      for (const button of document.querySelectorAll<HTMLButtonElement>(
        ".seat-list .seat-mix-trigger",
      )) {
        const name = button.getAttribute("aria-label")!;
        const avatar = button.querySelector<HTMLElement>(".voice-avatar");
        const level = Number(avatar?.style.getPropertyValue("--person-energy"));
        sample.remoteNonzeroTicks[name] ??= 0;
        sample.remotePeaks[name] ??= 0;
        if (level > 0) sample.remoteNonzeroTicks[name] += 1;
        sample.remotePeaks[name] = Math.max(sample.remotePeaks[name], level);
      }
    }, 200);
    target.voiceSustainedProbe = {
      sample,
      stop() {
        stopped = true;
        window.clearInterval(timer);
        video.cancelVideoFrameCallback(frameHandle);
        delete target.voiceSustainedProbe;
      },
    };
  });
}

async function sustainedPlaybackSample(
  page: Page,
): Promise<SustainedPlaybackSample> {
  return page.evaluate(() => {
    const probe = (window as SustainedPlaybackWindow).voiceSustainedProbe;
    if (!probe) throw new Error("Sustained playback probe is missing");
    return probe.sample;
  });
}

async function stopSustainedPlayback(page: Page): Promise<void> {
  await page.evaluate(() =>
    (window as SustainedPlaybackWindow).voiceSustainedProbe?.stop(),
  );
}

async function slider(
  panel: Locator,
  label: string,
  value: number,
  maximum: number,
) {
  const control = panel.getByRole("slider", { name: label, exact: true });
  await expect(control).toHaveAttribute("max", String(maximum));
  await control.focus();
  await control.press(value > maximum / 2 ? "End" : "Home");
  const difference = value > maximum / 2 ? maximum - value : value;
  for (let index = 0; index < difference; index += 1)
    await control.press(value > maximum / 2 ? "ArrowLeft" : "ArrowRight");
  await expect(control).toHaveValue(String(value));
}

async function openHostMixer(page: Page) {
  await expect(page.locator(".audience-panel .seat-list")).toBeVisible();
  const trigger = memberButton(page, "Host");
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const mixer = page.getByRole("dialog", {
    name: "Host 收听音量",
    exact: true,
  });
  const volume = mixer.getByRole("slider", { name: "Host 收听音量" });
  await expect(volume).toBeFocused();
  await expect(volume).toBeInViewport();
  return { mixer, volume, trigger };
}

function duckingControls(panel: Locator) {
  return {
    toggle: panel.getByRole("checkbox", {
      name: "有人发言时自动压低节目",
      exact: true,
    }),
    slider: panel.getByRole("slider", {
      name: "节目压低幅度",
      exact: true,
    }),
    input: panel.getByRole("textbox", {
      name: "精确设置节目压低幅度百分比",
      exact: true,
    }),
  };
}

async function expectAlignedFaders(panel: Locator) {
  // Microphone gain, voice master, program and (when opted in) duck amount.
  const faders = panel.locator(".voice-option-group > .voice-level");
  await expect(faders).toHaveCount(
    (await duckingControls(panel).toggle.isChecked()) ? 4 : 3,
  );
  const positions = await faders.evaluateAll((rows) =>
    rows.map((row) => {
      const track = row.querySelector(".voice-level__track");
      const input = row.querySelector(".voice-level__readout input");
      if (!track || !input) throw new Error("Missing track or percentage");
      const rail = track.getBoundingClientRect();
      const field = input.getBoundingClientRect();
      const style = getComputedStyle(input);
      if (!rail.width || !field.width || style.textAlign !== "right")
        throw new Error("Expected visible track and right-aligned percentage");
      return {
        left: rail.left,
        right: rail.right,
        fieldRight: field.right,
        digitRight:
          field.right -
          parseFloat(style.borderRightWidth) -
          parseFloat(style.paddingRight),
      };
    }),
  );
  for (const edge of ["left", "right", "fieldRight", "digitRight"] as const) {
    const values = positions.map((position) => position[edge]);
    expect(
      Math.max(...values) - Math.min(...values),
      `${edge}: ${JSON.stringify(positions)}`,
    ).toBeLessThanOrEqual(1);
  }
}

async function expectSixPublications() {
  // A total of six tracks alone would not catch a silent seat and a duplicate.
  await expect
    .poll(async () =>
      (await participants())
        .filter(({ tracks }) => tracks.length === 1 && !tracks[0]!.muted)
        .map(({ name }) => name)
        .sort(),
    )
    .toEqual([...seats].sort());
  await expectChannelSize(6);
}

test("six authenticated seats auto-join receive-only, then each publish one microphone and receive five", async ({
  browser,
}, testInfo) => {
  const clients: Array<{ context: BrowserContext; page: Page }> = [];
  try {
    const host = await client(browser);
    clients.push(host);
    // The default Chromium fake source can be silent between intermittent
    // pulses. Keep fake-device acquisition, then feed the real graph and SFU
    // the same continuous 330 Hz reference used by the playback gate.
    const nativeFake =
      (process.env.VOICE_SIX_NATIVE_FAKE ??
        process.env.VOICE_FIVE_NATIVE_FAKE) === "1";
    if (!nativeFake) await installStableMicrophones(host.context, true);
    await createRoom(host.page);
    for (const name of viewers) {
      const viewer = await client(browser);
      clients.push(viewer);
      if (!nativeFake) await installStableMicrophones(viewer.context, true);
      await login(viewer.page, name);
      await expect(viewer.page).toHaveURL(host.page.url());
      await expectVoiceJoined(viewer.page);
    }
    await expectChannelSize(6);
    const initial = await connections();
    for (const { page } of clients) {
      await expect(page.locator(".seat-list li")).toHaveCount(6);
      expect(await captureCount(page)).toBe(0);
      const dock = voiceDock(page);
      await dock.getByRole("button", { name: "静音所有语音" }).hover();
      const master = dock.getByRole("slider", { name: "语音总音量" });
      await expect(master).toHaveValue("50");
      await expect(master).toHaveAttribute("aria-orientation", "vertical");
      if (page === host.page) {
        await master.press("ArrowUp");
        await dock
          .getByRole("button", { name: "打开麦克风", exact: true })
          .hover();
        await expect(master).toBeFocused();
        await master.press("ArrowDown");
        await expect(master).toHaveValue("50");
      }
      await master.press("Escape");
      await expect(master).toBeHidden();
    }
    expect(
      (await participants()).every(
        (participant) =>
          participant.identity.startsWith("v3:") &&
          participant.tracks.length === 0,
      ),
    ).toBe(true);
    await host.page
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect(voiceStatus(host.page)).toHaveAttribute(
      "title",
      /麦克风开启 · 正在发送$/,
    );
    await expect
      .poll(async () =>
        (await participants()).reduce((sum, p) => sum + p.tracks.length, 0),
      )
      .toBe(1);
    expect(await captureCount(host.page)).toBe(1);
    expect(await liveCaptureCount(host.page)).toBe(1);
    expect((await audioEvidence(host.page)).activeFixtureContexts).toBe(
      nativeFake ? 0 : 1,
    );
    for (const { page } of clients.slice(1)) {
      expect(await captureCount(page)).toBe(0);
      await enableVoiceOutput(page);
      const baseline = (await audioEvidence(page)).receivedBytes;
      await expect
        .poll(
          async () => {
            // This receive-only graph has the output and one remote analyser.
            // RTP bytes alone do not demonstrate non-silent decoded audio.
            const sample = await audioEvidence(page);
            return {
              receivers: sample.audioReceivers,
              advancing: sample.receivedBytes > baseline,
              outputAndRemote: sample.analyserRms.filter((rms) => rms > 0.001)
                .length,
            };
          },
          { intervals: [37, 53, 71] },
        )
        .toEqual({ receivers: 1, advancing: true, outputAndRemote: 2 });
      await expectRemoteLevel(page, "Host");
      await expectSilentDecoderBridges(page, 1);
    }
    await expect
      .poll(async () => (await audioEvidence(host.page)).cap96k)
      .toBe(true);
    await testInfo.attach("actual-rtc-audio-summary", {
      body: JSON.stringify(
        await Promise.all(clients.map(({ page }) => audioEvidence(page))),
      ),
      contentType: "application/json",
    });
    // Keep the Host's original publication. Exercise all 30 directed paths
    // at once, after the isolated Host-to-listener checks above.
    await Promise.all(
      clients
        .slice(1)
        .map(({ page }) =>
          page.getByRole("button", { name: "打开麦克风", exact: true }).click(),
        ),
    );
    await expectSixPublications();
    const fullDuplex = await Promise.all(
      clients.map(async ({ page }, index) => {
        await expect(voiceStatus(page)).toHaveAttribute(
          "title",
          /麦克风开启 · 正在发送$/,
        );
        await enableVoiceOutput(page);
        await expectSilentDecoderBridges(page, 5);
        const baseline = await audioEvidence(page);
        await expect
          .poll(async () => {
            const sample = await audioEvidence(page);
            return {
              receivers: sample.audioReceivers,
              receiving: sample.receivedBytes > baseline.receivedBytes,
              sending: sample.sentBytes > baseline.sentBytes,
              cap96k: sample.cap96k,
              contexts: sample.activeContexts,
              fixtures: sample.activeFixtureContexts,
            };
          })
          .toEqual({
            receivers: 5,
            receiving: true,
            sending: true,
            cap96k: true,
            contexts: 1,
            fixtures: nativeFake ? 0 : 1,
          });
        const remotes = seats.filter((_, i) => i !== index);
        await Promise.all(remotes.map((name) => expectRemoteLevel(page, name)));
        expect(await captureCount(page)).toBe(1);
        expect(await liveCaptureCount(page)).toBe(1);
        return {
          name: seats[index],
          remotes,
          audio: await audioEvidence(page),
        };
      }),
    );
    await testInfo.attach("six-seat-full-duplex", {
      body: JSON.stringify(fullDuplex),
      contentType: "application/json",
    });
    await host.page.screenshot({
      path: testInfo.outputPath("voice-desktop.png"),
      fullPage: true,
    });
    await Promise.all(
      clients.map(async ({ page }) => {
        await page
          .getByRole("button", { name: "关闭麦克风", exact: true })
          .click();
        await expect.poll(() => liveCaptureCount(page)).toBe(0);
        await expect
          .poll(async () => (await audioEvidence(page)).activeFixtureContexts)
          .toBe(0);
      }),
    );
    await expect
      .poll(async () =>
        (await participants()).reduce((sum, p) => sum + p.tracks.length, 0),
      )
      .toBe(0);
    for (const { page } of clients) await expectSilentDecoderBridges(page, 0);
    await closeRoom(host.page);
    for (const { page } of clients) {
      await expect(page).toHaveURL(page === host.page ? /\/admin$/ : /\/$/);
      await expectVoiceJoined(page);
    }
    expect(await connections()).toEqual(initial);
    for (const { page } of clients) {
      expect(await captureCount(page)).toBe(1);
      expect(await liveCaptureCount(page)).toBe(0);
      await leaveChannel(page);
      await expect
        .poll(() => audioEvidence(page))
        .toMatchObject({
          activeContexts: 0,
          activeFixtureContexts: 0,
          activePeers: 0,
          bridges: [],
        });
    }
    await expectChannelSize(0);
  } finally {
    await testInfo.attach("six-seat-final-audio-observations", {
      body: JSON.stringify(
        await Promise.all(
          clients.map(async ({ page }) => {
            try {
              return await audioEvidence(page);
            } catch {
              return null;
            }
          }),
        ),
      ),
      contentType: "application/json",
    });
    for (const { context } of [...clients].reverse())
      await disposeClient(context);
  }
});

test("volume restores for stable fixture devices after refresh, same-browser tab handoff is explicit and mobile mixer is usable", async ({
  browser,
}, testInfo) => {
  const host = await client(browser);
  const viewer = await client(browser);
  await installStableMicrophones(viewer.context);
  try {
    await createRoom(host.page);
    await login(viewer.page, "Simple");
    await expect(viewer.page).toHaveURL(host.page.url());
    await expectVoiceJoined(viewer.page);
    const { mixer, volume, trigger } = await openHostMixer(viewer.page);
    await expect(volume).toHaveValue("100");
    await slider(mixer, "Host 收听音量", 500, 500);
    await mixer.getByRole("button", { name: "静音 Host" }).click();
    await expect(volume).toHaveValue("0");
    await mixer.getByRole("button", { name: "恢复 Host 声音" }).click();
    await expect(volume).toHaveValue("500");
    await volume.press("Escape");
    await expect(mixer).toBeHidden();
    await expect(trigger).toBeFocused();
    const desktop = await openVoiceSettings(viewer.page);
    await slider(desktop, "语音总音量", 0, 100);
    await expectAlignedFaders(desktop);
    const duck = duckingControls(desktop);
    await expect(duck.toggle).not.toBeChecked();
    await expect(duck.slider).toHaveCount(0);
    await expect(duck.input).toHaveCount(0);
    await duck.toggle.check();
    await expect(duck.slider).toBeVisible();
    await expect(duck.slider).toHaveAttribute("min", "0");
    await expect(duck.slider).toHaveAttribute("max", "100");
    await expect(duck.slider).toHaveValue("50");
    await expect(duck.input).toHaveValue("50");
    await duck.slider.fill("63");
    await expect(duck.input).toHaveValue("63");
    expect(await captureCount(viewer.page)).toBe(0);
    const microphoneGain = desktop.getByRole("slider", {
      name: "我的麦克风发送增益",
      exact: true,
    });
    await expect(microphoneGain).toBeDisabled();
    await expect(microphoneGain).toHaveValue("100");
    await testInfo.attach("microphone-device-before-first-open", {
      body: JSON.stringify(await microphoneDeviceEvidence(viewer.page)),
      contentType: "application/json",
    });
    await desktop
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect(
      desktop.getByRole("button", { name: "关闭麦克风", exact: true }),
    ).toBeVisible();
    await testInfo.attach("microphone-device-after-open", {
      body: JSON.stringify(await microphoneDeviceEvidence(viewer.page)),
      contentType: "application/json",
    });
    // Chromium's default fake device has a synthetic group with no matching
    // concrete microphone. Its gain must expire with this capture instead
    // of being persisted under the default route or a guessed hardware ID.
    await expect(microphoneGain).toBeEnabled();
    await expect(microphoneGain).toHaveValue("100");
    await microphoneGain.fill("165");
    await expect(microphoneGain).toHaveValue("165");
    await desktop
      .getByRole("button", { name: "关闭麦克风", exact: true })
      .click();
    await expect.poll(() => liveCaptureCount(viewer.page)).toBe(0);
    await expect(microphoneGain).toBeDisabled();
    await expect(microphoneGain).toHaveValue("100");
    await desktop.getByRole("button", { name: "打开麦克风" }).click();
    await expect(microphoneGain).toBeEnabled();
    await expect(microphoneGain).toHaveValue("100");
    // Positive noise presets share the same capture. Crossing to "off" with
    // a silenced unknown device must stop, not recapture at unity gain.
    const calls = await captureCount(viewer.page);
    const noise = desktop.getByRole("slider", { name: "降噪强度" });
    await desktop.getByRole("button", { name: "降噪：均衡" }).click();
    await expect(noise).toHaveValue("3");
    await expect(microphoneGain).toBeEnabled();
    expect(await captureCount(viewer.page)).toBe(calls);
    await microphoneGain.fill("0");
    await expect(microphoneGain).toHaveValue("0");
    await desktop.getByRole("button", { name: "降噪：关闭" }).click();
    await expect(noise).toHaveValue("0");
    await expect.poll(() => liveCaptureCount(viewer.page)).toBe(0);
    await expect(
      desktop.getByRole("button", { name: "打开麦克风" }),
    ).toBeVisible();
    expect(await captureCount(viewer.page)).toBe(calls);
    await desktop.getByRole("button", { name: "降噪：轻度" }).click();
    const concreteDevice = await viewer.page.evaluate(async () => {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.find(
        (device) =>
          device.kind === "audioinput" &&
          device.deviceId &&
          !["default", "communications"].includes(device.deviceId),
      )?.deviceId;
    });
    expect(concreteDevice).toBeTruthy();
    await desktop
      .getByLabel("输入设备", { exact: true })
      .selectOption(concreteDevice!);
    await desktop
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect(
      desktop.getByRole("button", { name: "关闭麦克风" }),
    ).toBeVisible();
    await expect(microphoneGain).toBeEnabled();
    await slider(desktop, "我的麦克风发送增益", 175, 200);
    await desktop
      .getByRole("button", { name: "关闭麦克风", exact: true })
      .click();
    await expect.poll(() => liveCaptureCount(viewer.page)).toBe(0);
    await expect(microphoneGain).toHaveValue("175");
    await closeVoiceSettings(viewer.page);
    await viewer.page.reload();
    await expectVoiceJoined(viewer.page);
    await openHostMixer(viewer.page);
    await expect(volume).toHaveValue("500");
    await mixer.getByRole("button", { name: "关闭收听音量" }).click();
    await openVoiceSettings(viewer.page);
    await expect(
      desktop.getByRole("slider", { name: "语音总音量" }),
    ).toHaveValue("0");
    expect(await captureCount(viewer.page)).toBe(0);
    const restoredDevices = await microphoneDeviceEvidence(viewer.page);
    await expect(duck.toggle).toBeChecked();
    await expect(duck.slider).toHaveValue("63");
    expect(restoredDevices.selectedInputAvailable).toBe(true);
    await testInfo.attach("microphone-device-after-refresh", {
      body: JSON.stringify(restoredDevices),
      contentType: "application/json",
    });
    // This is the explicitly selected concrete fixture, not the default alias.
    // Its saved gain is visible without secretly opening the device.
    await expect(microphoneGain).toBeEnabled();
    await expect(microphoneGain).toHaveValue("175");
    expect(await captureCount(viewer.page)).toBe(0);
    await desktop
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect(
      desktop.getByRole("button", { name: "关闭麦克风" }),
    ).toBeVisible();
    await expect(microphoneGain).toBeEnabled();
    await expect(microphoneGain).toHaveValue("175");
    await desktop
      .getByRole("button", { name: "关闭麦克风", exact: true })
      .click();
    await expect.poll(() => liveCaptureCount(viewer.page)).toBe(0);
    await closeVoiceSettings(viewer.page);
    const second = await viewer.context.newPage();
    await second.goto(viewer.page.url());
    await expect(voiceStatus(second)).toContainText("语音由另一标签页使用");
    await second
      .getByRole("button", { name: "在此标签页使用语音", exact: true })
      .click();
    await expectVoiceJoined(second);
    await expect(voiceStatus(viewer.page)).toContainText(
      "语音由另一标签页使用",
    );
    await second.setViewportSize({ width: 390, height: 844 });
    const mobile = await openHostMixer(second);
    await expect(mobile.volume).toHaveValue("500");
    await mobile.mixer
      .getByRole("button", { name: "重置 Host 收听音量为 100%" })
      .click();
    await expect(mobile.volume).toHaveValue("100");
    await mobile.trigger.click();
    await expect(mobile.mixer).toBeHidden();
    const drawer = await openVoiceSettings(second);
    await expectAlignedFaders(drawer);
    expect(
      await second.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await second.screenshot({
      path: testInfo.outputPath("voice-mobile.png"),
      fullPage: true,
    });
    await expect(
      drawer.getByRole("button", { name: "收起语音设置" }),
    ).toBeFocused();
    await expect.poll(() => liveCaptureCount(second)).toBe(0);
    await drawer
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    const stop = drawer.getByRole("button", {
      name: "关闭麦克风",
      exact: true,
    });
    await expect(stop).toBeVisible();
    await expect.poll(() => liveCaptureCount(second)).toBeGreaterThan(0);
    const body = drawer.locator(".voice-option-scroll");
    await body.evaluate((el) => (el.scrollTop = el.scrollHeight));
    expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(stop).toBeInViewport({ ratio: 1 });
    await stop.click();
    await expect.poll(() => liveCaptureCount(second)).toBe(0);
    const mobileDuck = duckingControls(drawer);
    await expect(mobileDuck.toggle).toBeChecked();
    await expect(mobileDuck.slider).toHaveValue("63");
    await mobileDuck.input.fill("73");
    await mobileDuck.input.press("Enter");
    await expect(mobileDuck.slider).toHaveValue("73");
    await mobileDuck.toggle.uncheck();
    await expect(mobileDuck.slider).toHaveCount(0);
    await expect(mobileDuck.input).toHaveCount(0);
    await mobileDuck.toggle.check();
    await expect(mobileDuck.slider).toHaveValue("73");
    await closeVoiceSettings(second);
    await viewer.page.getByRole("link", { name: "设置", exact: true }).click();
    const settings = duckingControls(
      viewer.page.locator(".sound-channel--listen"),
    );
    await expect(settings.toggle).toBeChecked();
    await expect(settings.slider).toHaveValue("73");
    await viewer.page.reload();
    await expect(settings.slider).toHaveValue("73");
    await settings.slider.fill("42");
    await expect(settings.input).toHaveValue("42");
    expect(await captureCount(viewer.page)).toBe(0);
    await closeRoom(host.page);
    await second.close();
    await viewer.page.getByRole("link", { name: "SimpleWatch 门厅" }).click();
    await viewer.page.getByRole("button", { name: "退出账户" }).click();
    await expect(viewer.page.getByLabel("账户名称")).toBeVisible();
    await login(viewer.page, "Simple");
    await viewer.page.getByRole("link", { name: "声音与设备" }).click();
    await expect(settings.toggle).toBeChecked();
    await expect(settings.slider).toHaveValue("42");
    await settings.toggle.uncheck();
    await expect(settings.slider).toHaveCount(0);
    await expect(settings.input).toHaveCount(0);
    await viewer.page.reload();
    await expect(settings.toggle).not.toBeChecked();
    await expect(settings.slider).toHaveCount(0);
    await settings.toggle.check();
    await expect(settings.slider).toHaveValue("42");
    await expect(
      viewer.page.getByRole("slider", { name: "语音总音量", exact: true }),
    ).toHaveValue("0");
  } finally {
    await testInfo.attach("microphone-device-before-cleanup", {
      body: JSON.stringify(await microphoneDeviceEvidence(viewer.page)),
      contentType: "application/json",
    });
    await disposeClient(viewer.context);
    await disposeClient(host.context);
  }
});

test("LiveKit active speaker ducks only the opted-in viewer and restores the program on microphone close", async ({
  browser,
}) => {
  const host = await client(browser);
  const viewer = await client(browser);
  await installStableMicrophones(host.context, true);
  try {
    await createRoom(host.page);
    await host.page
      .getByLabel("选择点播影片")
      .selectOption({ label: "sync-player-fixture.mp4" });
    await login(viewer.page, "Simple");
    await expect(viewer.page).toHaveURL(host.page.url());
    await expectVoiceJoined(viewer.page);
    for (const { page } of [host, viewer]) {
      const options = await openVoiceSettings(page);
      await options
        .getByRole("slider", { name: "节目音量", exact: true })
        .fill("80");
      await closeVoiceSettings(page);
      await enableVoiceOutput(page);
    }
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await viewer.page
      .getByRole("button", { name: "跟随播放", exact: true })
      .click();
    const video = viewer.page.locator("video");
    const hostChannel = memberButton(viewer.page, "Host").locator(
      ".voice-avatar",
    );
    const expectLevels = async (expected: number) => {
      await expect(video).toHaveJSProperty("volume", expected);
      await expect(video).toHaveJSProperty("muted", false);
      await expect(host.page.locator("video")).toHaveJSProperty("volume", 0.8);
      await expect(video).toHaveJSProperty("paused", false);
      await expect(video).toHaveJSProperty("playbackRate", 1);
    };
    const panel = await openVoiceSettings(viewer.page);
    const duck = duckingControls(panel);
    await duck.toggle.check();
    await expect(duck.slider).toHaveValue("50");
    await closeVoiceSettings(viewer.page);
    await expectLevels(0.8);
    await host.page
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expect(hostChannel).toHaveAttribute("data-speaking", "true");
    await expectLevels(0.4);
    await openVoiceSettings(viewer.page);
    await duck.slider.fill("75");
    await closeVoiceSettings(viewer.page);
    await expectLevels(0.2);
    await host.page
      .getByRole("button", { name: "关闭麦克风", exact: true })
      .click();
    await expect(hostChannel).toHaveAttribute("data-speaking", "false");
    await expectLevels(0.8);
    await openVoiceSettings(viewer.page);
    await expect(duck.slider).toHaveValue("75");
    await closeVoiceSettings(viewer.page);
    await expect.poll(() => liveCaptureCount(host.page)).toBe(0);
    expect(await captureCount(viewer.page)).toBe(0);
    await closeRoom(host.page);
  } finally {
    await Promise.all([
      disposeClient(viewer.context),
      disposeClient(host.context),
    ]);
  }
});

test("program playback and Host seek remain stable while a known-tone voice channel opens and closes", async ({
  browser,
}, testInfo) => {
  const host = await client(browser);
  const viewer = await client(browser);
  let currentCycle = 0;
  await installStableMicrophones(host.context, true);
  try {
    await createRoom(host.page);
    await host.page
      .getByLabel("选择点播影片")
      .selectOption({ label: "sync-player-fixture.mp4" });
    await login(viewer.page, "Simple");
    for (const { page } of [host, viewer]) {
      await expect(page.locator("video")).toHaveAttribute(
        "src",
        `/api/v1/media/${mediaId}/content`,
      );
    }
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    await viewer.page
      .getByRole("button", { name: "跟随播放", exact: true })
      .click();
    await expect
      .poll(() =>
        viewer.page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.currentTime),
      )
      .toBeGreaterThan(1);
    for (let cycle = 0; cycle < 20; cycle += 1) {
      currentCycle = cycle;
      await host.page
        .getByRole("button", { name: "打开麦克风", exact: true })
        .click();
      await expect(
        host.page.getByRole("button", { name: "关闭麦克风", exact: true }),
      ).toBeVisible();
      await enableVoiceOutput(viewer.page);
      await expectSilentDecoderBridges(viewer.page, 1);
      await expectRemoteLevel(viewer.page, "Host");
      await host.page
        .getByRole("button", { name: "关闭麦克风", exact: true })
        .click();
      await expect.poll(() => liveCaptureCount(host.page)).toBe(0);
      await expect
        .poll(
          async () => (await audioEvidence(host.page)).activeFixtureContexts,
        )
        .toBe(0);
      await expectSilentDecoderBridges(viewer.page, 0);
      // The SDK briefly creates silence-detection contexts and closes them.
      // Assert the settled owner count rather than sampling that 200 ms probe.
      await expect
        .poll(async () => (await audioEvidence(host.page)).activeContexts)
        .toBe(1);
    }
    expect(
      await viewer.page
        .locator("video")
        .evaluate((video: HTMLVideoElement) => ({
          paused: video.paused,
          rate: video.playbackRate,
          muted: video.muted,
          error: video.error?.code ?? null,
        })),
    ).toEqual({ paused: false, rate: 1, muted: false, error: null });
    const progress = host.page.getByRole("slider", { name: "播放进度" });
    await progress.focus();
    await progress.press("Home");
    for (let index = 0; index < 20; index += 1)
      await progress.press("ArrowRight");
    await progress.press("Tab");
    await expect
      .poll(async () => {
        const a = await host.page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.currentTime);
        const b = await viewer.page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.currentTime);
        return Math.abs(a - b);
      })
      .toBeLessThan(0.5);
    const liveIdentities = await connections();
    await closeRoom(host.page);
    await expect(viewer.page).toHaveURL("https://127.0.0.1:18443/");
    expect(await connections()).toEqual(liveIdentities);
    await host.page
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await expectSilentDecoderBridges(viewer.page, 1);
    await expectRemoteLevel(viewer.page, "Host");
    for (const { page } of [host, viewer]) {
      await leaveChannel(page);
      await expect
        .poll(async () => (await audioEvidence(page)).activeContexts)
        .toBe(0);
      await expect
        .poll(async () => (await audioEvidence(page)).activePeers)
        .toBe(0);
      await expect
        .poll(async () => (await audioEvidence(page)).activeFixtureContexts)
        .toBe(0);
      await expectSilentDecoderBridges(page, 0);
    }
  } finally {
    await testInfo.attach("microphone-cycle-before-cleanup", {
      body: JSON.stringify({
        cycle: currentCycle,
        host: await audioEvidence(host.page),
        viewer: await audioEvidence(viewer.page),
        devices: await microphoneDeviceEvidence(host.page),
      }),
      contentType: "application/json",
    });
    await disposeClient(viewer.context);
    await disposeClient(host.context);
  }
});

test("real stereo capture survives the production processor, Opus SFU and remote receiver", async ({
  browser,
}, testInfo) => {
  const host = await client(browser);
  const viewer = await client(browser);
  try {
    await createRoom(host.page);
    await login(viewer.page, "Simple");
    await expect(viewer.page).toHaveURL(host.page.url());
    await expectVoiceJoined(viewer.page);
    const panel = await openVoiceSettings(host.page);
    await panel
      .getByLabel("麦克风处理模式", { exact: true })
      .selectOption("original");
    // Replace only this test's fake capture with independent left/right test tones.
    // Neither microphone hardware nor a speaker is used to generate the fixture.
    await host.page.evaluate(() => {
      const nativeFakeCapture = navigator.mediaDevices.getUserMedia.bind(
        navigator.mediaDevices,
      );
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const fake = await nativeFakeCapture(constraints);
        fake.getTracks().forEach((track) => track.stop());
        const fixture = window as unknown as InstrumentedWindow;
        const context = new fixture.voiceNativeAudioContext({
          sampleRate: 48_000,
        });
        fixture.voiceFixtureContextObservations.push(context);
        await context.resume();
        const merger = context.createChannelMerger(2);
        const destination = context.createMediaStreamDestination();
        destination.channelCount = 2;
        destination.channelCountMode = "explicit";
        merger.connect(destination);
        const tones = [330, 550].map((frequency, channel) => {
          const oscillator = context.createOscillator();
          oscillator.frequency.value = frequency;
          const gain = context.createGain();
          gain.gain.value = 0.03;
          oscillator.connect(gain).connect(merger, 0, channel);
          oscillator.start();
          return oscillator;
        });
        const track = destination.stream.getAudioTracks()[0]!;
        const stop = track.stop.bind(track);
        let stopped = false;
        track.stop = () => {
          if (stopped) return;
          stopped = true;
          stop();
          tones.forEach((tone) => tone.stop());
          void context.close();
        };
        (
          window as unknown as InstrumentedWindow
        ).voiceCaptureObservation.tracks.push(track);
        return destination.stream;
      };
    });
    await panel
      .getByRole("button", { name: "打开麦克风", exact: true })
      .click();
    await panel.getByText("语音诊断", { exact: true }).click();
    await expect(panel.getByText(/当前采集：双声道/)).toBeVisible();
    await closeVoiceSettings(host.page);
    await enableVoiceOutput(viewer.page);
    await expect
      .poll(async () => (await audioEvidence(viewer.page)).receivedBytes)
      .toBeGreaterThan(1_000);
    await testInfo.attach("stereo-published-track-state", {
      body: JSON.stringify(
        (await participants()).map((participant) => ({
          tracks: participant.tracks.map((track) => ({
            muted: track.muted,
            type: track.type,
            stereo: track.stereo,
          })),
        })),
      ),
      contentType: "application/json",
    });
    await expectSilentDecoderBridges(viewer.page, 1);
    const result = await viewer.page.evaluate(async () => {
      const candidates = (
        window as unknown as InstrumentedWindow
      ).voicePeerObservations
        .flatMap((peer) => peer.getReceivers())
        .filter(
          (value) =>
            value.track.kind === "audio" && value.track.readyState === "live",
        );
      let receiver: RTCRtpReceiver | undefined;
      for (const candidate of candidates) {
        const stats = await candidate.getStats();
        let hasAudio = false;
        stats.forEach((raw) => {
          const row = raw as { type: string; bytesReceived?: number };
          if (row.type === "inbound-rtp" && (row.bytesReceived ?? 0) > 0)
            hasAudio = true;
        });
        if (hasAudio) {
          receiver = candidate;
          break;
        }
      }
      if (!receiver) throw new Error("No real audio receiver");
      const context = new AudioContext({ sampleRate: 48_000 });
      await context.resume();
      const source = context.createMediaStreamSource(
        new MediaStream([receiver.track]),
      );
      const splitter = context.createChannelSplitter(2);
      source.connect(splitter);
      const meters = [0, 1].map((channel) => {
        const analyser = context.createAnalyser();
        analyser.fftSize = 16384;
        analyser.smoothingTimeConstant = 0;
        splitter.connect(analyser, channel);
        return analyser;
      });
      const frequencies: number[][] = [[], []];
      const levels: number[][] = [[], []];
      const separations: number[][] = [[], []];
      try {
        // Fill a whole FFT window after starting the independent observation
        // graph. The production graph must already be decoding on its own.
        await new Promise((resolve) => setTimeout(resolve, 400));
        for (let iteration = 0; iteration < 20; iteration += 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          for (const [channel, meter] of meters.entries()) {
            const samples = new Float32Array(meter.fftSize);
            meter.getFloatTimeDomainData(samples);
            let sum = 0;
            for (const sample of samples) sum += sample ** 2;
            const spectrum = new Float32Array(meter.frequencyBinCount);
            meter.getFloatFrequencyData(spectrum);
            const binHz = context.sampleRate / meter.fftSize;
            let dominantBin = Math.ceil(200 / binHz);
            for (
              let bin = dominantBin;
              bin <= Math.floor(700 / binHz);
              bin += 1
            )
              if (spectrum[bin]! > spectrum[dominantBin]!) dominantBin = bin;
            const tonePeak = (frequency: number) => {
              const center = Math.round(frequency / binHz);
              return Math.max(...spectrum.slice(center - 2, center + 3));
            };
            frequencies[channel]!.push(dominantBin * binHz);
            separations[channel]!.push(
              tonePeak(channel === 0 ? 330 : 550) -
                tonePeak(channel === 0 ? 550 : 330),
            );
            levels[channel]!.push(Math.sqrt(sum / samples.length));
          }
        }
        const average = (values: number[]) =>
          values.reduce((total, value) => total + value, 0) / values.length;
        return {
          frequencies: frequencies.map(average),
          rms: levels.map(average),
          separationDb: separations.map(average),
        };
      } finally {
        source.disconnect();
        splitter.disconnect();
        meters.forEach((meter) => meter.disconnect());
        await context.close();
      }
    });
    await testInfo.attach("real-stereo-rtc-spectrum", {
      body: JSON.stringify({
        result,
        sender: await audioEvidence(host.page),
        receiver: await audioEvidence(viewer.page),
      }),
      contentType: "application/json",
    });
    expect(result.frequencies[0]).toBeGreaterThan(324);
    expect(result.frequencies[0]).toBeLessThan(336);
    expect(result.frequencies[1]).toBeGreaterThan(544);
    expect(result.frequencies[1]).toBeLessThan(556);
    expect(result.rms.every((value) => value > 0.01)).toBe(true);
    expect(result.separationDb.every((value) => value > 10)).toBe(true);
    expect((await audioEvidence(host.page)).cap96k).toBe(true);
    await closeRoom(host.page);
  } finally {
    await disposeClient(viewer.context);
    await disposeClient(host.context);
  }
});

test("optional sustained six-seat voice and VOD capacity gate", async ({
  browser,
}, testInfo) => {
  const seconds = Number(process.env.VOICE_SOAK_SECONDS ?? 0);
  test.skip(
    !Number.isFinite(seconds) || seconds < 60,
    "Set VOICE_SOAK_SECONDS=1800 for the explicit 30-minute local soak",
  );
  test.setTimeout(seconds * 1_000 + 180_000);
  const clients: Array<{ context: BrowserContext; page: Page }> = [];
  const observations: Array<{
    elapsedSec: number;
    clients: Awaited<ReturnType<typeof audioEvidence>>[];
    playback: SustainedPlaybackSample[];
  }> = [];
  try {
    const host = await client(browser);
    clients.push(host);
    // Unlike a fake camera's periodic clicks, these reference inputs are
    // continuous, so a silent interval really does mean a lost audio path.
    const nativeFake = process.env.VOICE_SIX_NATIVE_FAKE === "1";
    if (!nativeFake) await installStableMicrophones(host.context, true);
    await createRoom(host.page);
    await host.page
      .getByLabel("选择点播影片")
      .selectOption({ label: "sync-player-fixture.mp4" });
    for (const username of viewers) {
      const viewer = await client(browser);
      clients.push(viewer);
      if (!nativeFake) await installStableMicrophones(viewer.context, true);
      await login(viewer.page, username);
      await expect(viewer.page).toHaveURL(host.page.url());
      await expectVoiceJoined(viewer.page);
    }
    for (const { page } of clients) {
      await page
        .getByRole("button", { name: "打开麦克风", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "关闭麦克风", exact: true }),
      ).toBeVisible();
    }
    await expectSixPublications();
    for (const { page } of clients) {
      await enableVoiceOutput(page);
      await expectSilentDecoderBridges(page, 5);
      await observeSustainedPlayback(page);
    }
    await host.page
      .getByRole("button", { name: "▶ 播放", exact: true })
      .click();
    for (const { page } of clients)
      if (page !== host.page)
        await page
          .getByRole("button", { name: "跟随播放", exact: true })
          .click();
    const startedAt = Date.now();
    let previous: Awaited<ReturnType<typeof audioEvidence>>[] | undefined;
    let previousPlayback: SustainedPlaybackSample[] | undefined;
    while (Date.now() - startedAt < seconds * 1_000) {
      await host.page.waitForTimeout(10_000);
      const current = await Promise.all(
        clients.map(({ page }) => audioEvidence(page)),
      );
      const playback = await Promise.all(
        clients.map(({ page }) => sustainedPlaybackSample(page)),
      );
      for (const [index, observation] of current.entries()) {
        expect(observation.audioReceivers).toBe(5);
        expect(observation.activeContexts).toBe(1);
        expect(observation.activeFixtureContexts).toBe(nativeFake ? 0 : 1);
        expect(observation.cap96k).toBe(true);
        await expectSilentDecoderBridges(clients[index]!.page, 5);
        expect(await liveCaptureCount(clients[index]!.page)).toBe(1);
        const rendered = playback[index]!;
        expect(
          rendered.renderedFrames -
            (previousPlayback?.[index]?.renderedFrames ?? 0),
        ).toBeGreaterThan(30);
        expect(rendered.maximumFrameGapMs).toBeLessThan(2_000);
        // Count alone cannot distinguish the five expected peers from a
        // duplicated, stale or self-monitoring signal after reconnection.
        expect(Object.keys(rendered.remoteNonzeroTicks).sort()).toEqual(
          seats
            .filter((_, peer) => peer !== index)
            .map((name) => `调节 ${name} 收听音量`)
            .sort(),
        );
        for (const [name, ticks] of Object.entries(
          rendered.remoteNonzeroTicks,
        )) {
          expect(
            ticks,
            seats[index] + " ← " + name + " should have a live audio level",
          ).toBeGreaterThan(
            previousPlayback?.[index]?.remoteNonzeroTicks[name] ?? 0,
          );
          expect(rendered.remotePeaks[name]).toBeGreaterThan(0);
        }
        if (previous) {
          expect(observation.receivedBytes).toBeGreaterThan(
            previous[index]!.receivedBytes,
          );
          expect(observation.sentBytes).toBeGreaterThan(
            previous[index]!.sentBytes,
          );
        }
        expect(
          await clients[index]!.page.locator("video").evaluate(
            (video: HTMLVideoElement) => ({
              paused: video.paused,
              rate: video.playbackRate,
              error: video.error?.code ?? null,
            }),
          ),
        ).toEqual({ paused: false, rate: 1, error: null });
      }
      observations.push({
        elapsedSec: Math.round((Date.now() - startedAt) / 1_000),
        clients: current,
        playback,
      });
      previous = current;
      previousPlayback = playback;
      if (
        await host.page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.currentTime > 40)
      ) {
        const progress = host.page.getByRole("slider", { name: "播放进度" });
        await progress.focus();
        await progress.press("Home");
        for (let index = 0; index < 5; index += 1)
          await progress.press("ArrowRight");
        await progress.press("Tab");
      }
    }
    const beforeClose = await connections();
    await closeRoom(host.page);
    for (const { page } of clients) {
      await expect(page).toHaveURL(page === host.page ? /\/admin$/ : /\/$/);
      await expectVoiceJoined(page);
      expect(await liveCaptureCount(page)).toBe(1);
    }
    expect(await connections()).toEqual(beforeClose);
    for (const { page } of clients) {
      await stopSustainedPlayback(page);
      await leaveChannel(page);
      expect(
        await page.evaluate(
          () =>
            (window as SustainedPlaybackWindow).voiceSustainedProbe ===
            undefined,
        ),
      ).toBe(true);
      await expect.poll(() => liveCaptureCount(page)).toBe(0);
      await expect
        .poll(async () => (await audioEvidence(page)).activeContexts)
        .toBe(0);
      await expect
        .poll(async () => (await audioEvidence(page)).activeFixtureContexts)
        .toBe(0);
      await expectSilentDecoderBridges(page, 0);
    }
  } finally {
    await testInfo.attach("sustained-local-rtc-samples", {
      body: JSON.stringify({ requestedSeconds: seconds, observations }),
      contentType: "application/json",
    });
    for (const { context } of [...clients].reverse())
      await disposeClient(context);
  }
});
