import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import {
  channelName,
  connections,
  expectChannelSize,
  participants,
  rtc,
} from "./channel.js";
import {
  closeFixtureRoom,
  logoutFixtureSession,
  stopFixturePageActivity,
} from "./cleanup.js";
import {
  channelDock,
  leaveChannel,
  closeVoiceSettings,
  enableVoiceOutput,
  expectRemoteLevel,
  expectVoiceJoined,
  openVoiceSettings,
  voiceStatus,
} from "./voice-ui.js";

// All endpoints and credentials below belong to the loopback-only voice gate.
const origin = "https://127.0.0.1:18443";
const hostPassword = "player-host-test-password-24-characters";
const viewerPassword = "player-viewer-test-password-24-characters";
const inputA = "voice-lifecycle-fake-input-a";
const inputB = "voice-lifecycle-fake-input-b";

type Mode = "dialogue" | "original";

interface Observations {
  documentId: string;
  requests: Array<{ input: string; mode: Mode }>;
  tracks: MediaStreamTrack[];
  contexts: AudioContext[];
  fixtureContexts: AudioContext[];
  peers: RTCPeerConnection[];
  elements: HTMLAudioElement[];
}

interface LifecycleWindow extends Window {
  voiceLifecycle: Observations;
}

interface Client {
  context: BrowserContext;
  page: Page;
  username: "Host" | "Simple";
  documentId?: string;
}

async function client(browser: Browser, username: Client["username"]) {
  const context = await browser.newContext({
    baseURL: origin,
    ignoreHTTPSErrors: true,
  });
  // Chromium's fake UI accepts getUserMedia without granting a persistent
  // permission ("prompt" both before and after capture). Simulate the user's
  // previous grant on this ephemeral origin, never on their browser profile.
  await context.grantPermissions(["microphone"], { origin });
  await context.addInitScript(
    ({ first, second }) => {
      const state: Observations = {
        documentId: crypto.randomUUID(),
        requests: [],
        tracks: [],
        contexts: [],
        fixtureContexts: [],
        peers: [],
        elements: [],
      };
      (window as unknown as LifecycleWindow).voiceLifecycle = state;
      const NativePeer = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends NativePeer {
        constructor(configuration?: RTCConfiguration) {
          super(configuration);
          state.peers.push(this);
        }
      };
      const NativeContext = window.AudioContext;
      window.AudioContext = class extends NativeContext {
        constructor(options?: AudioContextOptions) {
          super(options);
          state.contexts.push(this);
        }
      };
      const createElement = document.createElement.bind(document);
      document.createElement = ((
        name: string,
        options?: ElementCreationOptions,
      ) => {
        const element = createElement(name, options);
        if (name.toLowerCase() === "audio")
          state.elements.push(element as HTMLAudioElement);
        return element;
      }) as Document["createElement"];

      // Chromium's runner uses --use-fake-device-for-media-stream. Acquire and
      // release that fake device, then supply a known 0.03-amplitude test tone.
      // This avoids treating the browser's low/intermittent default fake signal
      // as a decoder failure. Only capture is synthetic; the production audio
      // processor, browser encoder/decoder, application API and SFU remain real.
      const nativeCapture = navigator.mediaDevices.getUserMedia.bind(
        navigator.mediaDevices,
      );
      const inputs = [first, second].map((deviceId, index) => ({
        kind: "audioinput" as const,
        deviceId,
        groupId: `voice-lifecycle-fake-group-${index}`,
        label: `Lifecycle fake microphone ${index === 0 ? "A" : "B"}`,
        toJSON() {
          return {
            kind: this.kind,
            deviceId: this.deviceId,
            groupId: this.groupId,
            label: this.label,
          };
        },
      }));
      navigator.mediaDevices.enumerateDevices = () => Promise.resolve(inputs);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        if (!constraints?.audio || constraints.video)
          throw new Error("Lifecycle gate permits fake audio capture only");
        const audio =
          typeof constraints.audio === "object" ? constraints.audio : {};
        const constraint = audio.deviceId;
        const requested =
          typeof constraint === "string"
            ? constraint
            : constraint && !Array.isArray(constraint)
              ? (constraint.exact ?? constraint.ideal)
              : undefined;
        const id = typeof requested === "string" ? requested : first;
        const input = inputs.find((device) => device.deviceId === id);
        if (!input) throw new Error("Unexpected non-fixture input device");
        const nativeAudio = { ...audio };
        delete nativeAudio.deviceId;
        const dialogue = audio.echoCancellation;
        if (
          typeof dialogue !== "boolean" ||
          audio.noiseSuppression !== dialogue ||
          audio.autoGainControl !== dialogue
        )
          throw new Error("Unexpected microphone processing constraints");
        state.requests.push({
          input: id,
          mode: dialogue ? "dialogue" : "original",
        });
        const fake = await nativeCapture({
          audio: nativeAudio,
          video: false,
        });
        fake.getTracks().forEach((track) => track.stop());
        // Fixture donors are separate from application/SDK AudioContexts, but
        // must also close whenever the owned track ends.
        const donor = new NativeContext({ sampleRate: 48_000 });
        state.fixtureContexts.push(donor);
        await donor.resume();
        const destination = new MediaStreamAudioDestinationNode(donor, {
          channelCount: 1,
          channelCountMode: "explicit",
        });
        const tone = donor.createOscillator();
        tone.frequency.value = id === first ? 330 : 550;
        const gain = donor.createGain();
        gain.gain.value = 0.03;
        tone.connect(gain).connect(destination);
        tone.start();
        const track = destination.stream.getAudioTracks()[0]!;
        const settings = track.getSettings.bind(track);
        track.getSettings = () => ({
          ...settings(),
          deviceId: input.deviceId,
          groupId: input.groupId,
        });
        const stop = track.stop.bind(track);
        let stopped = false;
        track.stop = () => {
          if (stopped) return;
          stopped = true;
          tone.stop();
          tone.disconnect();
          gain.disconnect();
          stop();
          void donor.close();
        };
        state.tracks.push(track);
        return destination.stream;
      };
    },
    { first: inputA, second: inputB },
  );
  return { context, page: await context.newPage(), username } satisfies Client;
}

async function login(current: Client) {
  await current.page.goto("/");
  await current.page.getByLabel("账户名称").fill(current.username);
  await current.page
    .getByLabel("账户密码")
    .fill(current.username === "Host" ? hostPassword : viewerPassword);
  await current.page.getByRole("button", { name: /进入放映室/ }).click();
  current.documentId = await current.page.evaluate(
    () => (window as unknown as LifecycleWindow).voiceLifecycle.documentId,
  );
}

async function resources(page: Page) {
  return page.evaluate(() => {
    const state = (window as unknown as LifecycleWindow).voiceLifecycle;
    const bridges = state.elements.filter(
      (element) => element.dataset.simplewatchVoice === "playout-bridge",
    );
    return {
      documentId: state.documentId,
      calls: state.requests.length,
      lastRequest: state.requests.at(-1) ?? null,
      sendingTrackId:
        state.tracks.find(
          (track) => track.readyState === "live" && track.enabled,
        )?.id ?? null,
      liveTracks: state.tracks.filter((track) => track.readyState === "live")
        .length,
      endedTracks: state.tracks.filter((track) => track.readyState === "ended")
        .length,
      activeContexts: state.contexts.filter(
        (context) => context.state !== "closed",
      ).length,
      activeFixtureContexts: state.fixtureContexts.filter(
        (context) => context.state !== "closed",
      ).length,
      activePeers: state.peers.filter(
        (peer) => peer.connectionState !== "closed",
      ).length,
      connectedBridges: bridges.filter((element) => element.isConnected).length,
      retainedBridgeStreams: bridges.filter(
        (element) => element.srcObject !== null,
      ).length,
      allBridgesSilent: bridges.every(
        (element) =>
          element.muted && element.defaultMuted && element.volume === 0,
      ),
      allDetachedBridgesReleased: bridges.every(
        (element) =>
          element.isConnected || (element.paused && element.srcObject === null),
      ),
    };
  });
}

async function voiceJoined(
  current: Client,
  roomId: string,
  expectedCalls: number,
  restoreMode?: Mode,
) {
  await expect(current.page).toHaveURL(`${origin}/room/${roomId}`);
  await expectVoiceJoined(current.page);
  if (restoreMode)
    await microphoneLive(current, inputB, restoreMode, expectedCalls);
  else
    await expect(voiceStatus(current.page)).toHaveAttribute(
      "title",
      /麦克风关闭 · 未采集$/,
    );
  await expect
    .poll(async () => (await resources(current.page)).activeContexts)
    .toBe(1);
  const state = await resources(current.page);
  expect(state.documentId).toBe(current.documentId);
  expect(state.calls).toBe(expectedCalls);
  expect(state.liveTracks).toBe(restoreMode ? 1 : 0);
  expect(state.activeFixtureContexts).toBe(restoreMode ? 1 : 0);
  expect(state.allBridgesSilent).toBe(true);
}

async function receivedAudio(listener: Client, speaker: Client, away = false) {
  if (!away) {
    await enableVoiceOutput(listener.page);
    await expectRemoteLevel(listener.page, speaker.username);
  }
  const evidence = await samplePlayout(listener);
  expect(evidence.rms).toBeGreaterThan(0.001);
  expect(evidence.receivedBytes).toBeGreaterThan(0);
  expect(evidence.silentBridge).toBe(true);
  return evidence;
}

async function samplePlayout(listener: Client) {
  const bridge = listener.page.locator(
    'audio[data-simplewatch-voice="playout-bridge"]',
  );
  await expect(bridge).toHaveCount(1);
  // Inspect actual decoded samples using the existing application context and
  // a zero-gain probe, never a second audible output or another AudioContext.
  const evidence = await listener.page.evaluate(async () => {
    const state = (window as unknown as LifecycleWindow).voiceLifecycle;
    const context = state.contexts.find((entry) => entry.state === "running");
    const bridge = document.querySelector<HTMLAudioElement>(
      'audio[data-simplewatch-voice="playout-bridge"]',
    );
    if (!context || !(bridge?.srcObject instanceof MediaStream))
      throw new Error("Missing active received-audio path");
    const source = context.createMediaStreamSource(bridge.srcObject);
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    const silence = context.createGain();
    silence.gain.value = 0;
    source.connect(analyser).connect(silence).connect(context.destination);
    try {
      let rms = 0;
      const samples = new Float32Array(analyser.fftSize);
      for (let sample = 0; sample < 5; sample += 1) {
        await new Promise((resolveSample) => setTimeout(resolveSample, 50));
        analyser.getFloatTimeDomainData(samples);
        rms = Math.max(
          rms,
          Math.sqrt(
            samples.reduce((sum, value) => sum + value * value, 0) /
              samples.length,
          ),
        );
      }
      let receivedBytes = 0;
      for (const peer of state.peers) {
        if (peer.connectionState === "closed") continue;
        const stats = await peer.getStats();
        stats.forEach((entry) => {
          const row = entry as {
            type: string;
            kind?: string;
            bytesReceived?: number;
          };
          if (row.type === "inbound-rtp" && row.kind === "audio")
            receivedBytes += row.bytesReceived ?? 0;
        });
      }
      return {
        rms,
        receivedBytes,
        silentBridge:
          bridge.muted && bridge.defaultMuted && bridge.volume === 0,
      };
    } finally {
      source.disconnect();
      analyser.disconnect();
      silence.disconnect();
    }
  });
  return evidence;
}

async function microphoneLive(
  current: Client,
  input: string,
  mode: Mode,
  expectedCalls: number,
) {
  // Reconfiguration can leave the previous button visible briefly. Require
  // exactly one new request and the old raw track's release as well.
  await expect
    .poll(() => resources(current.page))
    .toMatchObject({
      calls: expectedCalls,
      endedTracks: expectedCalls - 1,
      liveTracks: 1,
      activeContexts: 1,
      activeFixtureContexts: 1,
      lastRequest: { input, mode },
      sendingTrackId: expect.any(String),
    });
  await expect(
    current.page.getByRole("button", { name: "关闭麦克风", exact: true }),
  ).toBeVisible();
}

async function closeMicrophone(
  current: Client,
  listener: Client,
  expectedCalls: number,
) {
  await current.page
    .getByRole("button", { name: "关闭麦克风", exact: true })
    .click();
  await expect
    .poll(() => resources(current.page))
    .toMatchObject({
      calls: expectedCalls,
      liveTracks: 0,
      endedTracks: expectedCalls,
      activeFixtureContexts: 0,
    });
  await expect(
    listener.page.locator('audio[data-simplewatch-voice="playout-bridge"]'),
  ).toHaveCount(0);
}

async function backgroundAudio(
  speaker: Client,
  listener: Client,
  beforeBytes: number,
) {
  const { sendingTrackId, calls } = await resources(speaker.page);
  expect(sendingTrackId).not.toBeNull();
  const sameTrack = async () => {
    expect(await resources(speaker.page)).toMatchObject({
      calls,
      liveTracks: 1,
      sendingTrackId,
      activeFixtureContexts: 1,
    });
  };
  // Simulate browser lifecycle notifications, not an OS-level app suspension.
  // Keep the listener visible and verify real decoded samples while hidden.
  await speaker.page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await sameTrack();
  await speaker.page.evaluate(() => {
    Object.defineProperties(document, {
      visibilityState: { configurable: true, value: "hidden" },
      hidden: { configurable: true, value: true },
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  let hidden: Awaited<ReturnType<typeof receivedAudio>>;
  try {
    hidden = await receivedAudio(listener, speaker);
    expect(hidden.receivedBytes).toBeGreaterThan(beforeBytes);
    await sameTrack();
  } finally {
    await speaker.page.evaluate(() => {
      Reflect.deleteProperty(document, "visibilityState");
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
  }
  expect(await speaker.page.evaluate(() => document.visibilityState)).toBe(
    "visible",
  );
  const resumed = await receivedAudio(listener, speaker);
  expect(resumed.receivedBytes).toBeGreaterThan(hidden.receivedBytes);
  await sameTrack();
  return { sendingTrackId, hidden, resumed };
}

async function released(current: Client, expectedCalls: number) {
  await expect
    .poll(async () => {
      const state = await resources(current.page);
      return {
        tracks: state.liveTracks,
        contexts: state.activeContexts,
        fixtureContexts: state.activeFixtureContexts,
        peers: state.activePeers,
        bridges: state.connectedBridges,
        retainedStreams: state.retainedBridgeStreams,
      };
    })
    .toEqual({
      tracks: 0,
      contexts: 0,
      fixtureContexts: 0,
      peers: 0,
      bridges: 0,
      retainedStreams: 0,
    });
  const state = await resources(current.page);
  expect(state.documentId).toBe(current.documentId);
  expect(state.calls).toBe(expectedCalls);
  expect(state.endedTracks).toBe(expectedCalls);
  expect(state.allBridgesSilent).toBe(true);
  expect(state.allDetachedBridgesReleased).toBe(true);
}

async function cleanup(clients: Client[], roomId?: string) {
  const failures: unknown[] = [];
  try {
    await stopFixturePageActivity(clients.map((current) => current.context));
  } catch (error) {
    failures.push(error);
  }
  const host = clients.find((current) => current.username === "Host");
  if (host && roomId) {
    try {
      await closeFixtureRoom(host.context, roomId);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const current of [...clients].reverse()) {
    try {
      await logoutFixtureSession(current.context);
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        await current.context.close();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  return failures;
}

test("standalone mic check stops capture before replay and never publishes or changes room entry", async ({
  browser,
}) => {
  const host: Client = await client(browser, "Host");
  const page = host.page;
  let failures: unknown[] = [];
  try {
    await login(host);
    await expect(page).toHaveURL(/\/admin/);
    await expectVoiceJoined(page);
    await leaveChannel(page);
    await expectChannelSize(0);
    await page.goto("/settings");
    const section = page.getByRole("region", { name: "本机试音" });
    await expect(section).toBeVisible();
    host.documentId = (await resources(page)).documentId;
    await released(host, 0);
    const writes: string[] = [];
    page.on("request", (request) => {
      if (!["GET", "HEAD"].includes(request.method()))
        writes.push(new URL(request.url()).pathname);
    });
    const entry = page.getByRole("checkbox", { name: /下次.*自动开麦/ });
    await expect(entry).not.toBeChecked();
    const record = section.getByRole("button", { name: "麦克风试音" });
    await record.click();
    await expect(section).toHaveAttribute("data-step", "recording");
    expect(await resources(page)).toMatchObject({
      calls: 1,
      liveTracks: 1,
      activePeers: 0,
    });
    await expect(section).toHaveAttribute("data-step", "saved");
    expect(await resources(page)).toMatchObject({
      calls: 1,
      liveTracks: 0,
      activeFixtureContexts: 0,
      activePeers: 0,
    });
    await section.getByRole("button", { name: "试听" }).click();
    await expect(section).toHaveAttribute("data-step", "playing");
    await expect(section).toHaveAttribute("data-step", "saved");
    await section.getByRole("button", { name: "清除" }).click();
    await released(host, 1);
    await record.click();
    await expect(section).toHaveAttribute("data-step", "recording");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await released(host, 2);
    await expect(record).toBeVisible();
    await expect(entry).not.toBeChecked();
    expect(writes).toEqual([]);
  } finally {
    failures = await cleanup([host]);
  }
  if (failures.length)
    throw new AggregateError(failures, "Mic check cleanup failed");
});

test("a voice-only retry does not consume remembered microphone consent or switch on an idle microphone", async ({
  browser,
}) => {
  const host: Client = await client(browser, "Host");
  const { page } = host;
  let roomId: string | undefined;
  let failures: unknown[] = [];
  try {
    await login(host);
    await page.getByRole("button", { name: /开启放映室/ }).click();
    await page
      .getByRole("button", { name: "进入主持房间", exact: true })
      .click();
    await expect(page).toHaveURL(/\/room\//);
    roomId = new URL(page.url()).pathname.split("/").at(-1);
    if (!roomId) throw new Error("Missing fixture room id");
    const room = roomId;
    await voiceJoined(host, room, 0);
    const entry = (await openVoiceSettings(page)).getByRole("checkbox", {
      name: /下次.*自动开麦/,
    });
    await entry.check();
    await closeVoiceSettings(page);
    await expect.poll(async () => (await participants()).length).toBe(1);
    const [participant] = await participants();
    if (!participant) throw new Error("Missing test voice participant");
    await rtc.removeParticipant(channelName, participant.identity);
    await page
      .getByRole("button", { name: "加入语音频道", exact: true })
      .click();
    await voiceJoined(host, room, 0);
    await openVoiceSettings(page);
    await expect(entry).toBeChecked();
    await closeVoiceSettings(page);
    expect((await resources(page)).calls).toBe(0);
    await page.reload();
    await expectVoiceJoined(page);
    await microphoneLive(host, inputA, "dialogue", 1);
    await openVoiceSettings(page);
    await entry.uncheck();
    await closeVoiceSettings(page);
    await microphoneLive(host, inputA, "dialogue", 1);
    await page.reload();
    host.documentId = (await resources(page)).documentId;
    await voiceJoined(host, room, 0);
  } finally {
    failures = await cleanup([host], roomId);
  }
  if (failures.length)
    throw new AggregateError(failures, "Voice retry cleanup failed");
});

test("channel continuity keeps microphones and PTT across tools and admin close", async ({
  browser,
}, testInfo) => {
  const host = await client(browser, "Host");
  const viewer = await client(browser, "Simple");
  const clients = [host, viewer];
  const bar = (page: Page) =>
    page.getByRole("complementary", { name: "后台放映室" });
  const evidence: unknown[] = [];
  let roomId: string | undefined;
  let failures: unknown[] = [];
  try {
    await login(host);
    await host.page.getByRole("button", { name: /开启放映室/ }).click();
    await host.page
      .getByRole("button", { name: "进入主持房间", exact: true })
      .click();
    await expect(host.page).toHaveURL(/\/room\//);
    roomId = new URL(host.page.url()).pathname.split("/").at(-1);
    if (!roomId) throw new Error("Missing fixture room id");
    await login(viewer);
    for (const current of clients) {
      await voiceJoined(current, roomId, 0);
      if (current === viewer) {
        const first = await receivedAudio(viewer, host);
        const v = viewer.page;
        await v.getByRole("link", { name: "设置", exact: true }).click();
        await expect(voiceStatus(v)).toContainText("麦克风关闭");
        const next = await receivedAudio(viewer, host, true);
        expect(next.receivedBytes).toBeGreaterThan(first.receivedBytes);
        await channelDock(v)
          .getByRole("button", { name: "静音所有语音" })
          .click();
        await channelDock(v)
          .getByRole("button", { name: "恢复语音总音量" })
          .click();
        await v.goBack();
        await expect(v).toHaveURL(origin + "/room/" + roomId);
        await v.goForward();
        await expect(voiceStatus(v)).toContainText("麦克风关闭");
        const back = await receivedAudio(viewer, host, true);
        expect(back.receivedBytes).toBeGreaterThan(next.receivedBytes);
        expect((await resources(v)).calls).toBe(0);
        await bar(v).getByRole("button", { name: "回房间" }).click();
        await expect(bar(v)).toHaveCount(0);
        evidence.push({ listeningWhileMuted: [first, next, back] });
      }
      await current.page
        .getByRole("button", { name: "打开麦克风", exact: true })
        .click();
      await microphoneLive(current, inputA, "dialogue", 1);
    }
    for (const speaker of clients) {
      const { page } = speaker;
      const listener = speaker === host ? viewer : host;
      const original = await resources(page);
      const initial = await receivedAudio(listener, speaker);
      let bytes = initial.receivedBytes;
      if (speaker === host) {
        // A zero fader is not a closed mic. Verify at the far end, not just
        // the sender's label, and keep the original publication and capture.
        const options = await openVoiceSettings(page);
        const fader = options.getByRole("slider", {
          name: "我的麦克风发送增益",
          exact: true,
        });
        await fader.fill("0");
        await expect(fader).toHaveValue("0");
        await closeVoiceSettings(page);
        await page.getByRole("link", { name: "设置", exact: true }).click();
        await expect(voiceStatus(page)).toContainText("增益为零");
        await expect
          .poll(async () => (await samplePlayout(listener)).rms)
          .toBeLessThan(0.0003);
        const silent = await samplePlayout(listener);
        expect(silent.rms).toBeLessThan(0.0003);
        expect(silent.silentBridge).toBe(true);
        expect(silent.receivedBytes).toBeGreaterThanOrEqual(bytes);
        expect(await resources(page)).toMatchObject({
          calls: 1,
          liveTracks: 1,
          sendingTrackId: original.sendingTrackId,
        });
        await bar(page).getByRole("button", { name: "回房间" }).click();
        const again = await openVoiceSettings(page);
        await again
          .getByRole("slider", { name: "我的麦克风发送增益", exact: true })
          .fill("100");
        await closeVoiceSettings(page);
        // A pause lets the neural path engage. The isolated 330 Hz sine
        // is not speech and can be suppressed below the avatar's 1% step.
        // Require actual decoded samples here, not a speaking animation.
        await expect
          .poll(async () => (await samplePlayout(listener)).rms)
          .toBeGreaterThan(0.001);
        const processed = await samplePlayout(listener);
        expect(processed.rms).toBeGreaterThan(0.001);
        expect(processed.receivedBytes).toBeGreaterThan(silent.receivedBytes);
        const control = await openVoiceSettings(page);
        await control
          .getByRole("button", { name: "降噪：基础", exact: true })
          .click();
        await expect(
          control.getByRole("slider", { name: "降噪强度" }),
        ).toHaveValue("1");
        await closeVoiceSettings(page);
        const restored = await receivedAudio(listener, speaker);
        expect(restored.rms).toBeGreaterThan(initial.rms * 0.7);
        evidence.push({
          zeroGain: { before: initial, silent, processed, restored },
        });
        bytes = restored.receivedBytes;
      }
      const verify = async (path: string) => {
        await expect(page).toHaveURL(origin + path);
        if (path.startsWith("/room/")) {
          await expect(bar(page)).toHaveCount(0);
          await expect(
            page.getByRole("button", { name: "关闭麦克风", exact: true }),
          ).toBeVisible();
        } else {
          await expect(
            channelDock(page).getByRole("button", {
              name: "关闭麦克风",
              exact: true,
            }),
          ).toBeVisible();
          await expect(page.locator(".room-shell")).toBeHidden();
        }
        const audio = await receivedAudio(listener, speaker);
        expect(audio.receivedBytes).toBeGreaterThan(bytes);
        bytes = audio.receivedBytes;
        expect(await resources(page)).toMatchObject({
          documentId: original.documentId,
          calls: 1,
          liveTracks: 1,
          sendingTrackId: original.sendingTrackId,
          activeFixtureContexts: 1,
        });
        evidence.push({ speaker: speaker.username, path, audio });
      };
      await page.getByRole("link", { name: "设置", exact: true }).click();
      await verify("/settings");
      // The SDK used to leave on the cancellable event, before the upload
      // confirmation could keep the user on this page.
      if (speaker === host) {
        await page.evaluate(() => {
          window.addEventListener(
            "beforeunload",
            (event) => event.preventDefault(),
            { once: true },
          );
        });
        const cancelled = page.waitForEvent("dialog").then(async (dialog) => {
          expect(dialog.type()).toBe("beforeunload");
          await dialog.dismiss();
        });
        await page.evaluate(() => window.location.reload());
        await cancelled;
        await verify("/settings");
      }
      await page.getByRole("link", { name: "连接诊断", exact: true }).click();
      await verify("/diagnostics");
      await bar(page).getByRole("button", { name: "回房间" }).click();
      await verify("/room/" + roomId);
    }

    // Positive control: the exact same body shortcut must transmit in-room.
    const page = viewer.page;
    const panel = await openVoiceSettings(page);
    await panel.getByRole("checkbox", { name: "使用按键说话" }).check();
    await closeVoiceSettings(page);
    await page
      .getByRole("button", { name: "启用按键说话", exact: true })
      .click();
    await expect(voiceStatus(page)).toHaveAttribute(
      "title",
      /按键待命 · 麦克风仍在使用$/,
    );
    const pressSpace = async () => {
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement)
          document.activeElement.blur();
      });
      await page.keyboard.down("Space");
    };
    await pressSpace();
    try {
      await expect(voiceStatus(page)).toHaveAttribute(
        "title",
        /麦克风开启 · 正在发送$/,
      );
      await receivedAudio(host, viewer);
      const held = (await resources(page)).sendingTrackId;
      expect(held).toBeTruthy();
      // A release from another control isn't the end of the Space gesture.
      for (const name of ["静音所有语音", "恢复语音总音量"]) {
        await page.getByRole("button", { name, exact: true }).click();
        await expect(voiceStatus(page)).toHaveAttribute(
          "title",
          /麦克风开启 · 正在发送$/,
        );
        expect((await resources(page)).sendingTrackId).toBe(held);
      }
      await page.keyboard.up("Space");
      await expect(voiceStatus(page)).toHaveAttribute(
        "title",
        /按键待命 · 麦克风仍在使用$/,
      );
      const pttButton = page.locator(".voice-panel__ptt:visible");
      await pttButton.focus();
      for (const [modifier, key] of [
        ["Shift", "Space"],
        ["Control", "Enter"],
      ] as const) {
        await page.keyboard.down(modifier);
        await page.keyboard.down(key);
        try {
          await expect(pttButton).toHaveAttribute("aria-pressed", "false");
        } finally {
          await page.keyboard.up(key);
          await page.keyboard.up(modifier);
        }
      }
      await pttButton.hover();
      await page.mouse.down();
      try {
        await expect(pttButton).toHaveAttribute("aria-pressed", "true");
        for (const key of ["Space", "Enter"]) {
          await page.keyboard.press(key);
          await expect(pttButton).toHaveAttribute("aria-pressed", "true");
          expect((await resources(page)).sendingTrackId).toBe(held);
        }
      } finally {
        await page.mouse.up();
      }
      await expect(voiceStatus(page)).toHaveAttribute(
        "title",
        /按键待命 · 麦克风仍在使用$/,
      );
      await pressSpace();
      await expect(voiceStatus(page)).toHaveAttribute(
        "title",
        /麦克风开启 · 正在发送$/,
      );
      await page.getByRole("link", { name: "设置", exact: true }).click();
      await expect(channelDock(page)).toBeVisible();
    } finally {
      await page.keyboard.up("Space");
    }
    for (const path of ["/settings", "/diagnostics"]) {
      if (path === "/diagnostics")
        await page.getByRole("link", { name: "连接诊断", exact: true }).click();
      await expect(page).toHaveURL(origin + path);
      await pressSpace();
      try {
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        await expect(voiceStatus(page)).toHaveAttribute(
          "title",
          /麦克风开启 · 正在发送$/,
        );
        await page.evaluate(() => window.dispatchEvent(new Event("blur")));
        await expect(voiceStatus(page)).toHaveAttribute(
          "title",
          /按键待命 · 麦克风仍在使用$/,
        );
        expect(await resources(page)).toMatchObject({
          calls: 2,
          liveTracks: 1,
          sendingTrackId: null,
        });
      } finally {
        await page.keyboard.up("Space");
      }
    }

    // Check both sides of the PATCH to catch brief stop-and-rejoin cycles.
    const original = await connections();
    const sending = (await resources(host.page)).sendingTrackId;
    expect(sending).toBeTruthy();
    await host.page
      .getByRole("link", { name: "返回放映控制", exact: true })
      .click();
    await expect(
      channelDock(host.page).getByRole("button", {
        name: "关闭麦克风",
        exact: true,
      }),
    ).toBeVisible();
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let requested = false;
    await host.page.route(origin + "/api/v1/rooms/" + roomId, async (route) => {
      if (route.request().method() === "PATCH") {
        requested = true;
        await gate;
      }
      await route.continue();
    });
    try {
      await host.page
        .getByRole("button", { name: "强制关闭房间", exact: true })
        .click();
      await host.page
        .getByRole("dialog")
        .getByRole("button", { name: "关闭放映室", exact: true })
        .click();
      await expect.poll(() => requested).toBe(true);
      expect(await resources(host.page)).toMatchObject({
        calls: 1,
        liveTracks: 1,
        sendingTrackId: sending,
      });
      expect(await connections()).toEqual(original);
      expect((await resources(page)).liveTracks).toBe(1);
    } finally {
      resume();
    }
    await expect(bar(host.page)).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);
    await expect(page).toHaveURL(origin + "/diagnostics");
    roomId = undefined;
    expect(await connections()).toEqual(original);
    expect(await resources(host.page)).toMatchObject({
      calls: 1,
      liveTracks: 1,
      sendingTrackId: sending,
    });
    expect(await resources(viewer.page)).toMatchObject({
      calls: 2,
      liveTracks: 1,
      sendingTrackId: null,
    });
    await receivedAudio(viewer, host, true);
    await leaveChannel(host.page);
    await leaveChannel(viewer.page);
    await released(host, 1);
    await released(viewer, 2);
    await expectChannelSize(0);
  } finally {
    failures = await cleanup(clients, roomId);
    await testInfo.attach("room-continuity-audio", {
      body: JSON.stringify(evidence),
      contentType: "application/json",
    });
  }
  if (failures.length)
    throw new AggregateError(failures, "Room continuity cleanup failed");
});

test("twenty screenings preserve one voice connection without reacquiring microphones and release on explicit leave", async ({
  browser,
}, testInfo) => {
  test.setTimeout(20 * 45_000 + 90_000);
  const host: Client = await client(browser, "Host");
  const viewer: Client = await client(browser, "Simple");
  const clients = [host, viewer];
  const calls = new Map<Client, number>(clients.map((current) => [current, 0]));
  const modes = new Map<Client, Mode>(
    clients.map((current) => [current, "dialogue"]),
  );
  const nextCall = (current: Client) => {
    const value = calls.get(current)! + 1;
    calls.set(current, value);
    return value;
  };
  const rooms = new Set<string>();
  const observations: unknown[] = [];
  let roomId: string | undefined;
  let cleanupFailures: unknown[] = [];
  try {
    await login(host);
    let initial: Awaited<ReturnType<typeof connections>> | undefined;
    for (let cycle = 0; cycle < 20; cycle += 1) {
      await test.step(`room ${cycle + 1}: verify saved choice → input A → input B → mode → mute → reopen → leave live`, async () => {
        await expect(
          host.page.getByRole("button", { name: /开启放映室/ }),
        ).toBeVisible();
        await host.page.getByRole("button", { name: /开启放映室/ }).click();
        await host.page
          .getByRole("button", { name: "进入主持房间", exact: true })
          .click();
        await expect(host.page).toHaveURL(/\/room\//);
        const createdRoom = new URL(host.page.url()).pathname.split("/").at(-1);
        if (!createdRoom) throw new Error("Missing isolated room id");
        roomId = createdRoom;
        expect(rooms.has(roomId)).toBe(false);
        rooms.add(roomId);
        if (cycle === 0) await login(viewer);
        const speaker = cycle % 2 === 0 ? host : viewer;
        const listener = speaker === host ? viewer : host;
        // Both accounts start off. Thereafter the previous speaker alone left
        // live. The other user either never opened, or explicitly closed.
        await voiceJoined(speaker, createdRoom, calls.get(speaker)!);
        await voiceJoined(
          listener,
          createdRoom,
          calls.get(listener)!,
          cycle ? modes.get(listener) : undefined,
        );
        await expect.poll(async () => (await participants()).length).toBe(2);
        await expect
          .poll(async () =>
            (await participants()).map((entry) => entry.tracks.length).sort(),
          )
          .toEqual(cycle ? [0, 1] : [0, 0]);
        initial ??= await connections();
        expect(await connections()).toEqual(initial);
        const restored = cycle ? await receivedAudio(speaker, listener) : null;
        if (cycle)
          await closeMicrophone(listener, speaker, calls.get(listener)!);

        const mode = modes.get(speaker)!;
        const panel = await openVoiceSettings(speaker.page);
        await panel
          .getByLabel("输入设备", { exact: true })
          .selectOption(inputA);
        await closeVoiceSettings(speaker.page);
        await speaker.page
          .getByRole("button", { name: "打开麦克风", exact: true })
          .click();
        await microphoneLive(speaker, inputA, mode, nextCall(speaker));
        const first = await receivedAudio(listener, speaker);
        const background =
          cycle < 2
            ? await backgroundAudio(speaker, listener, first.receivedBytes)
            : null;

        // Explicit input and processing changes each replace the old track
        // once without a second click on the microphone switch.
        await openVoiceSettings(speaker.page);
        await panel
          .getByLabel("输入设备", { exact: true })
          .selectOption(inputB);
        await closeVoiceSettings(speaker.page);
        await microphoneLive(speaker, inputB, mode, nextCall(speaker));
        const second = await receivedAudio(listener, speaker);

        const nextMode = mode === "dialogue" ? "original" : "dialogue";
        await openVoiceSettings(speaker.page);
        await panel
          .getByLabel("麦克风处理模式", { exact: true })
          .selectOption(nextMode);
        await closeVoiceSettings(speaker.page);
        modes.set(speaker, nextMode);
        await microphoneLive(speaker, inputB, nextMode, nextCall(speaker));
        const third = await receivedAudio(listener, speaker);
        await closeMicrophone(speaker, listener, calls.get(speaker)!);
        await speaker.page
          .getByRole("button", { name: "打开麦克风", exact: true })
          .click();
        await microphoneLive(speaker, inputB, nextMode, nextCall(speaker));
        const fourth = await receivedAudio(listener, speaker);
        expect((await resources(listener.page)).calls).toBe(
          calls.get(listener),
        );

        // Closing a screening must not reacquire or stop an open microphone.
        const track = (await resources(speaker.page)).sendingTrackId;
        expect(track).toBeTruthy();
        await host.page
          .getByRole("button", { name: "关闭房间", exact: true })
          .click();
        await host.page
          .getByRole("dialog")
          .getByRole("button", { name: "关闭放映室", exact: true })
          .click();
        await expect(host.page).toHaveURL(`${origin}/admin`);
        await expect(viewer.page).toHaveURL(`${origin}/`);
        for (const current of clients) await expectVoiceJoined(current.page);
        expect(await connections()).toEqual(initial);
        expect(await resources(speaker.page)).toMatchObject({
          calls: calls.get(speaker),
          liveTracks: 1,
          sendingTrackId: track,
          activeContexts: 1,
        });
        observations.push({
          cycle: cycle + 1,
          speaker: speaker.username,
          mode,
          nextMode,
          restored: restored && { username: listener.username, ...restored },
          background,
          audio: [first, second, third, fourth],
          resources: await Promise.all(
            clients.map((current) => resources(current.page)),
          ),
        });
        roomId = undefined;
      });
    }
    expect(rooms.size).toBe(20);
    // Four captures per speaking turn; no extra cross-screening capture.
    for (const current of clients) {
      expect(calls.get(current)).toBe(40);
      await leaveChannel(current.page);
      await released(current, 40);
    }
    await expectChannelSize(0);
  } finally {
    await testInfo.attach("twenty-room-lifecycle-evidence", {
      body: JSON.stringify({
        completedCycles: observations.length,
        observations,
        finalResources: await Promise.all(
          clients.map(async (current) => ({
            username: current.username,
            state: await resources(current.page).catch((error: unknown) => ({
              unavailable:
                error instanceof Error ? error.message : String(error),
            })),
          })),
        ),
      }),
      contentType: "application/json",
    });
    cleanupFailures = await cleanup(clients, roomId);
    if (cleanupFailures.length) {
      await testInfo.attach("lifecycle-cleanup-failures", {
        body: JSON.stringify(
          cleanupFailures.map((error) =>
            error instanceof Error ? error.message : String(error),
          ),
        ),
        contentType: "application/json",
      });
    }
  }
  if (cleanupFailures.length)
    throw new AggregateError(cleanupFailures, "Lifecycle gate cleanup failed");
});
