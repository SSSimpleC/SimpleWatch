import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeAudioContext,
  FakeAudioElement,
  FakeLocalAudioTrack,
  FakeMediaStream,
  FakeMediaTrack,
  FakeRoom,
  installVoiceBrowser,
} from "./voice-fakes.js";
import { VoiceSession } from "../src/voice/session.js";
import type * as AudioCapture from "../src/voice/tab-audio.js";
import { captureChannelAudio } from "../src/voice/tab-audio.js";
vi.mock("../src/voice/tab-audio.js", async (load) => ({
  ...(await load<typeof AudioCapture>()),
  captureChannelAudio: vi.fn(),
}));
import {
  createDefaultAudioPreferences,
  getMicrophoneGain,
  voiceMixSettings,
  withMicrophoneGain,
} from "../src/preferences.js";
import { VoiceAudioGraph } from "../src/voice/audio-graph.js";
import { SpeechLine } from "../src/voice/speech-line.js";
import type { VoiceSessionOptions } from "../src/voice/session.js";
import type { VoiceSettings } from "../src/voice/types.js";

vi.mock("livekit-client", async () => {
  const fake = await import("./voice-fakes.js");
  return {
    Room: fake.FakeRoom,
    DisconnectReason: { PARTICIPANT_REMOVED: 4, DUPLICATE_IDENTITY: 2 },
    LocalAudioTrack: fake.FakeLocalAudioTrack,
    RoomEvent: fake.fakeRoomEvents,
    Track: {
      Kind: { Audio: "audio" },
      Source: {
        Microphone: "microphone",
        ScreenShareAudio: "screen_share_audio",
      },
    },
  };
});

const memberId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const deviceId = "00000000-0000-4000-8000-000000000003";
const settings: VoiceSettings = {
  masterVolume: 50,
  participantVolumes: {},
  microphoneGain: 100,
  inputDeviceId: "",
  mode: "dialogue",
};
let browser: ReturnType<typeof installVoiceBrowser>;
const sessions: VoiceSession[] = [];

function createSession(
  overrides: Partial<VoiceSessionOptions> = {},
): VoiceSession {
  const session = new VoiceSession({
    accountId: "me",
    channelId: "account-voice",
    members: [
      { id: memberId, accountId: "me", nickname: "Me" },
      { id: otherId, accountId: "friend", nickname: "Friend" },
    ],
    settings,
    getCredentials: () =>
      Promise.resolve({ url: "wss://voice.invalid", token: "private-token" }),
    onState: vi.fn(),
    ...overrides,
  });
  sessions.push(session);
  return session;
}

async function flush() {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

function visibility(state: "visible" | "hidden") {
  browser.document.visibilityState = state;
  browser.document.dispatchEvent(new Event("visibilitychange"));
}

// Mirror the SDK's publication registry at the instant Reconnected fires.
function reconnectParticipant(room: FakeRoom, published?: FakeLocalAudioTrack) {
  const audioTrackPublications = new Map<string, { track: unknown }>();
  if (published) audioTrackPublications.set("mic", { track: published });
  return Object.assign(room.localParticipant, {
    audioTrackPublications,
    permissions: { canPublish: true },
  });
}

function expectSendingGateNeverOpened(fromWrite = 0) {
  const gate = FakeAudioContext.instances[0]!.gains[3]!.gain;
  expect(gate.value).toBe(0);
  // A later correction is insufficient: even a brief ramp would leak audio.
  for (const write of gate.writes.slice(fromWrite)) {
    if (write.kind === "set" || write.kind === "ramp")
      expect(write.value).toBe(0);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(captureChannelAudio).mockReset();
  browser = installVoiceBrowser();
});
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.disconnect();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("voice session privacy and lifetime", () => {
  it.each([
    ["iPhone", 1],
    ["MacIntel", 5],
  ] as const)(
    "keeps %s media listening opt-in and yields before opening even a PTT mic",
    async (platform, maxTouchPoints) => {
      const audioSession = { type: "auto" };
      Object.assign(navigator, {
        audioSession,
        platform,
        maxTouchPoints,
        userAgent: platform,
      });
      const owner = createSession();
      await owner.connect();
      expect(owner.getState().mediaListening).toBe(false);
      expect(audioSession.type).toBe("auto");
      visibility("hidden");
      expect(owner.setMediaListening(true)).toBe(false);
      visibility("visible");
      expect(owner.setMediaListening(true)).toBe(true);
      expect(audioSession.type).toBe("playback");
      expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
      const opening = owner.openMicrophone(true);
      expect(audioSession.type).toBe("auto");
      expect(owner.setMediaListening(true)).toBe(false);
      await opening;
      expect(owner.getState().microphone).toBe("armed");
      expect(owner.setMediaListening(true)).toBe(false);
      await owner.closeMicrophone();
      expect(audioSession.type).toBe("auto");
      expect(owner.setMediaListening(true)).toBe(true);
      await owner.disconnect();
      expect(audioSession.type).toBe("auto");
    },
  );

  it("never overrides a page session requested by another feature or a silent rejection", async () => {
    Object.assign(navigator, {
      userAgent: "iPad",
      audioSession: {
        get type() {
          return "auto";
        },
        set type(_value: string) {
          /* ignored by policy */
        },
      },
    });
    const owner = createSession();
    await owner.connect();
    expect(owner.setMediaListening(true)).toBe(false);
    expect(owner.getState().mediaListening).toBe(false);
    const audioSession = { type: "auto" };
    Object.assign(navigator, { audioSession });
    expect(owner.setMediaListening(true)).toBe(true);
    audioSession.type = "transient";
    await owner.disconnect();
    expect(audioSession.type).toBe("transient");
  });

  it("does not choose media playback while cancelled permission is outstanding", async () => {
    Object.assign(navigator, {
      userAgent: "iPhone",
      audioSession: { type: "auto" },
    });
    let grant!: (stream: FakeMediaStream) => void;
    browser.mediaDevices.getUserMedia.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    const owner = createSession();
    await owner.connect();
    const opening = owner.openMicrophone();
    await owner.closeMicrophone();
    expect(owner.setMediaListening(true)).toBe(false);
    const raw = new FakeMediaTrack();
    grant(new FakeMediaStream([raw]));
    await opening;
    expect(raw.stop).toHaveBeenCalledOnce();
    expect(owner.setMediaListening(true)).toBe(true);
    expect(owner.setMediaListening(false)).toBe(true);
  });

  it("joins in receive-only mode without requesting a microphone or creating a local audio track", async () => {
    const session = createSession();
    await session.connect();
    expect(session.getState()).toMatchObject({
      connection: "connected",
      microphone: "off",
    });
    expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(FakeLocalAudioTrack.instances).toHaveLength(0);
    expect(
      FakeRoom.instances[0]?.localParticipant.publishTrack,
    ).not.toHaveBeenCalled();
    expect(FakeAudioContext.instances).toHaveLength(1);
  });

  it("keeps receiving when microphone permission is refused and never retries that permission", async () => {
    browser.mediaDevices.getUserMedia.mockRejectedValue(
      new DOMException("private text", "NotAllowedError"),
    );
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    expect(session.getState()).toMatchObject({
      connection: "connected",
      microphone: "error",
    });
    expect(session.getState().microphoneError).toContain("权限未授予");
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(FakeRoom.instances[0]?.disconnect).not.toHaveBeenCalled();
    expect(session.getState().microphoneError).not.toContain("private text");
  });

  it("mixes stereo input into a mono 96kbps microphone with gain restored before opening its sending gate", async () => {
    const raw = new FakeMediaTrack({
      channelCount: 2,
      deviceId: "stereo-input",
    });
    browser.mediaDevices.getUserMedia.mockResolvedValue(
      new FakeMediaStream([raw]),
    );
    const session = createSession({
      resolveMicrophoneGain: (id) => (id === "stereo-input" ? 175 : 100),
    });
    await session.connect();
    await session.openMicrophone();
    expect(
      FakeRoom.instances[0]?.localParticipant.publishTrack,
    ).toHaveBeenCalledWith(
      FakeLocalAudioTrack.instances[0],
      expect.objectContaining({
        audioPreset: { maxBitrate: 96000, priority: "high" },
        forceStereo: false,
        dtx: true,
        red: true,
      }),
    );
    expect(session.getState()).toMatchObject({
      microphone: "transmitting",
      captureChannels: 2,
      captureChannelsConfirmed: true,
      activeInputDeviceId: "stereo-input",
    });
    expect(FakeAudioContext.instances[0]?.destinations[0]?.channelCount).toBe(
      1,
    );
    expect(FakeAudioContext.instances[0]?.gains[2]?.gain.value).toBe(1.75);
    await session.closeMicrophone();
    expect(raw.readyState).toBe("ended");
    expect(session.getState().microphone).toBe("off");
  });

  it("keeps a saved zero gain closed when other mix controls change during publication", async () => {
    let publish!: () => void;
    FakeRoom.publishGate = new Promise((resolve) => {
      publish = resolve;
    });
    const session = createSession({
      resolveMicrophoneGain: (id) => (id === "mic-one" ? 0 : 100),
    });
    await session.connect();
    const opening = session.openMicrophone();
    await flush();
    const gains = FakeAudioContext.instances[0]!.gains;
    expect(session.getState().activeInputDeviceId).toBe("");
    expect(gains[2]!.gain.value).toBe(0);
    session.updateSettings({
      ...settings,
      masterVolume: 75,
      participantVolumes: { friend: 125 },
    });
    expect(gains[2]!.gain.value).toBe(0);
    publish();
    await opening;
    expect(session.getState().activeInputDeviceId).toBe("mic-one");
    expectSendingGateNeverOpened();
  });

  it.each([false, true])(
    "reads the actual hardware gain again after delayed unmute (PTT %s)",
    async (ptt) => {
      let gain = 150;
      const session = createSession({ resolveMicrophoneGain: () => gain });
      await session.connect();
      let publish!: () => void;
      FakeRoom.publishGate = new Promise((resolve) => {
        publish = resolve;
      });
      const opening = session.openMicrophone(ptt);
      await flush();
      const track = FakeLocalAudioTrack.instances[0]!;
      let unmute!: () => void;
      track.unmute.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            unmute = () => resolve(track);
          }),
      );
      publish();
      await flush();
      if (ptt) session.setPushToTalkPressed(true);
      await flush();
      gain = 0;
      unmute();
      await opening;
      await flush();
      const gains = FakeAudioContext.instances[0]!.gains;
      expect(gains[2]!.gain.value).toBe(0);
      expectSendingGateNeverOpened();
    },
  );

  it.each(["hidden", "cancelled"] as const)(
    "keeps automatic restoration cancellable through a delayed unmute (%s)",
    async (reason) => {
      const session = createSession();
      await session.connect();
      let publish!: () => void;
      FakeRoom.publishGate = new Promise((resolve) => {
        publish = resolve;
      });
      const opening = session.openMicrophone(
        false,
        false,
        () => document.visibilityState === "visible",
      );
      await flush();
      const track = FakeLocalAudioTrack.instances[0]!;
      let unmute!: () => void;
      track.unmute.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            unmute = () => resolve(track);
          }),
      );
      publish();
      await flush();
      expect(session.getState().microphone).toBe("requesting");
      if (reason === "hidden") visibility("hidden");
      else await session.closeMicrophone();
      unmute();
      await opening;
      expect(session.getState().microphone).toBe("off");
      expect(track.stop).toHaveBeenCalledOnce();
      expect(
        FakeRoom.instances[0]?.localParticipant.unpublishTrack,
      ).toHaveBeenCalledOnce();
      expectSendingGateNeverOpened();
    },
  );

  it.each([
    { reported: "mic-two", gain: 100, ptt: false },
    { reported: "default", gain: 100, ptt: true },
    { reported: "", gain: 0, ptt: false },
  ])(
    "rejects a substituted or unsafely anonymous input before publication: $reported",
    async ({ reported, gain, ptt }) => {
      const raw = new FakeMediaTrack({ deviceId: reported, groupId: "usb" });
      browser.mediaDevices.getUserMedia.mockResolvedValue(
        new FakeMediaStream([raw]),
      );
      if (reported === "default")
        browser.mediaDevices.enumerateDevices.mockResolvedValue([
          { kind: "audioinput", deviceId: "mic-two", groupId: "usb" },
        ]);
      const session = createSession({
        settings: { ...settings, inputDeviceId: "mic-one" },
        resolveMicrophoneGain: (id) => (id === "mic-one" ? gain : 100),
      });
      await session.connect();
      await session.openMicrophone(ptt, true);
      expect(session.getState()).toMatchObject({
        connection: "connected",
        microphone: "error",
      });
      expect(session.getState().microphoneError).toContain(
        gain ? "不一致" : "0%",
      );
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
      expect(raw.stop).toHaveBeenCalledOnce();
      expect(FakeLocalAudioTrack.instances).toHaveLength(0);
      expect(
        FakeRoom.instances[0]!.localParticipant.publishTrack,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "checks an anonymous exact selection again before opening the gate (PTT %s)",
    async (ptt) => {
      const raw = new FakeMediaTrack({});
      browser.mediaDevices.getUserMedia.mockResolvedValue(
        new FakeMediaStream([raw]),
      );
      let gain = 160;
      const session = createSession({
        settings: { ...settings, inputDeviceId: "mic-one" },
        resolveMicrophoneGain: () => gain,
      });
      await session.connect();
      let release!: () => void;
      FakeRoom.publishGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const opening = session.openMicrophone(ptt);
      await flush();
      expect(FakeAudioContext.instances[0]!.gains[2]!.gain.value).toBe(1);
      if (!ptt) gain = 0;
      release();
      await opening;
      if (ptt) {
        expect(session.getState().microphone).toBe("armed");
        raw.settings.deviceId = "mic-two";
        session.setPushToTalkPressed(true);
        await flush();
      }
      expectSendingGateNeverOpened();
      expect(raw.readyState).toBe("ended");
      expect(session.getState().microphone).toBe("off");
    },
  );

  it.each([false, true])(
    "latches a settings mute on a live anonymous exact input (PTT %s)",
    async (ptt) => {
      const raw = new FakeMediaTrack({});
      browser.mediaDevices.getUserMedia.mockResolvedValue(
        new FakeMediaStream([raw]),
      );
      let preferences = {
        ...createDefaultAudioPreferences(),
        inputDeviceId: "mic-one",
      };
      const initial = voiceMixSettings(preferences, {}, "");
      const session = createSession({
        settings: initial,
        resolveMicrophoneGain: (id) => getMicrophoneGain(preferences, id),
      });
      await session.connect();
      await session.openMicrophone(ptt);
      if (ptt) {
        session.setPushToTalkPressed(true);
        await flush();
      }
      const active = session.getState().activeInputDeviceId;
      expect(active).toBe("");
      expect(session.getState().microphone).toBe("transmitting");
      const gains = FakeAudioContext.instances[0]!.gains;
      const gate = gains[3]!.gain;
      expect(gate.value).toBe(1);

      preferences = withMicrophoneGain(preferences, 0);
      const muted = voiceMixSettings(preferences, {}, active);
      // useRoomVoice only forwards a changed serialized mix.
      expect(JSON.stringify(muted)).not.toBe(JSON.stringify(initial));
      const fromMute = gate.writes.length;
      session.updateSettings(muted);
      expect(gate.value).toBe(0);
      expect(gains[4]!.gain.value).toBe(0);
      expect(session.getState().temporaryMicGain).toBe(0);
      expect(session.isInputSilenced()).toBe(true);
      expect(session.setTemporaryGain(150)).toBe(false);
      browser.mediaDevices.dispatchEvent(new Event("devicechange"));
      if (ptt) {
        session.setPushToTalkPressed(false);
        await flush();
        session.setPushToTalkPressed(true);
        await flush();
      }
      expect(raw.readyState).toBe("live");

      preferences = withMicrophoneGain(preferences, 175);
      const restored = voiceMixSettings(preferences, {}, active);
      expect(restored).toEqual(initial);
      session.updateSettings(restored);
      expectSendingGateNeverOpened(fromMute);
      expect(session.setTemporaryGain(120)).toBe(true);
      expect(gains[2]!.gain.value).toBe(1.2);
      expect(gate.value).toBe(1);
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it.each(["absent", "throws", "rejects"])(
    "keeps default capture and active inputs usable when enumeration %s",
    async (failure) => {
      const raw = new FakeMediaTrack({ deviceId: "default", groupId: "usb" });
      browser.mediaDevices.getUserMedia.mockResolvedValueOnce(
        new FakeMediaStream([raw]),
      );
      const devices = browser.mediaDevices;
      if (failure === "absent")
        Object.assign(devices, { enumerateDevices: undefined });
      else if (failure === "throws")
        devices.enumerateDevices.mockImplementation(() => {
          throw new Error("unsupported");
        });
      else devices.enumerateDevices.mockRejectedValue(new Error("unsupported"));
      const session = createSession();
      await session.connect();
      await session.openMicrophone();
      expect(session.getState()).toMatchObject({
        microphone: "transmitting",
        activeInputDeviceId: "",
      });
      await session.closeMicrophone();
      await session.openMicrophone();
      devices.dispatchEvent(new Event("devicechange"));
      await flush();
      expect(session.getState()).toMatchObject({
        microphone: "transmitting",
        activeInputDeviceId: "mic-one",
      });
      expect(devices.getUserMedia).toHaveBeenCalledTimes(2);
    },
  );

  it("resolves a default capture alias to its unique hardware before restoring gain", async () => {
    const raw = new FakeMediaTrack({ deviceId: "default", groupId: "usb" });
    browser.mediaDevices.getUserMedia.mockResolvedValue(
      new FakeMediaStream([raw]),
    );
    browser.mediaDevices.enumerateDevices.mockResolvedValue([
      { kind: "audioinput", deviceId: "default", groupId: "usb" },
      { kind: "audioinput", deviceId: "usb-mic", groupId: "usb" },
    ]);
    const resolveMicrophoneGain = vi.fn(() => 175);
    const session = createSession({ resolveMicrophoneGain });
    await session.connect();
    await session.openMicrophone();
    expect(resolveMicrophoneGain).toHaveBeenCalledWith("usb-mic");
    expect(session.getState().activeInputDeviceId).toBe("usb-mic");
    expect(FakeAudioContext.instances[0]?.gains[2]?.gain.value).toBe(1.75);
    await session.closeMicrophone();
    expect(session.getState().activeInputDeviceId).toBe("usb-mic");
  });

  it("keeps unidentified microphone gain at 100% instead of inheriting a default-route gain", async () => {
    browser.mediaDevices.getUserMedia.mockResolvedValue(
      new FakeMediaStream([new FakeMediaTrack({ deviceId: "default" })]),
    );
    const resolveMicrophoneGain = vi.fn(() => 200);
    const session = createSession({
      settings: { ...settings, microphoneGain: 200 },
      resolveMicrophoneGain,
    });
    await session.connect();
    await session.openMicrophone();
    expect(resolveMicrophoneGain).not.toHaveBeenCalled();
    expect(session.getState().activeInputDeviceId).toBe("");
    expect(FakeAudioContext.instances[0]?.gains[2]?.gain.value).toBe(1);
    session.updateSettings({ ...settings, microphoneGain: 150 });
    expect(FakeAudioContext.instances[0]?.gains[2]?.gain.value).toBe(1);
    session.setTemporaryGain(140);
    expect(session.isInputSilenced()).toBe(false);
    session.updateSettings({ ...settings, masterVolume: 30 });
    expect(FakeAudioContext.instances[0]?.gains[2]?.gain.value).toBe(1.4);
    session.setTemporaryGain(0);
    expect(session.isInputSilenced()).toBe(true);
    expect(FakeAudioContext.instances[0]?.gains[3]?.gain.value).toBe(0);
    await session.closeMicrophone();
    expect(session.getState().temporaryMicGain).toBe(100);
  });

  it.each(["visible", "hidden"] as const)(
    "closes only a confirmed default input switch, including while %s",
    async (tab) => {
      const actual = { deviceId: "default", groupId: "usb" };
      const raw = new FakeMediaTrack(actual);
      browser.mediaDevices.getUserMedia.mockResolvedValue(
        new FakeMediaStream([raw]),
      );
      browser.mediaDevices.enumerateDevices.mockResolvedValue([
        { kind: "audioinput", deviceId: "usb-mic", groupId: "usb" },
        { kind: "audioinput", deviceId: "built-in", groupId: "internal" },
      ]);
      const session = createSession();
      await session.connect();
      await session.openMicrophone();
      expect(session.getState().activeInputDeviceId).toBe("usb-mic");
      visibility(tab);
      const count = browser.mediaDevices.enumerateDevices.mock.calls.length;
      actual.groupId = "internal";
      browser.mediaDevices.dispatchEvent(new Event("devicechange"));
      expect(raw.readyState).toBe("ended");
      expect(browser.mediaDevices.enumerateDevices).toHaveBeenCalledTimes(
        count,
      );
      await flush();
      expect(raw.stop).toHaveBeenCalled();
      expect(raw.readyState).toBe("ended");
      expect(
        FakeRoom.instances[0]!.localParticipant.unpublishTrack,
      ).toHaveBeenCalledOnce();
      expect(session.getState()).toMatchObject({
        microphone: "off",
        activeInputDeviceId: "",
      });
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it("does not confuse permission-driven device enumeration during publish with microphone removal", async () => {
    let release!: () => void;
    FakeRoom.publishGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = createSession();
    await session.connect();
    const opening = session.openMicrophone();
    await flush();
    browser.mediaDevices.dispatchEvent(new Event("devicechange"));
    await flush();
    release();
    await opening;
    expect(session.getState()).toMatchObject({
      microphone: "transmitting",
      activeInputDeviceId: "mic-one",
    });
    expect(FakeLocalAudioTrack.instances[0]!.raw.readyState).toBe("live");
    expect(
      FakeRoom.instances[0]!.localParticipant.unpublishTrack,
    ).not.toHaveBeenCalled();
  });

  it("stops a late permission result after leaving without ever publishing it", async () => {
    let release!: (value: FakeMediaStream) => void;
    browser.mediaDevices.getUserMedia.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const session = createSession();
    await session.connect();
    const opening = session.openMicrophone();
    await session.disconnect();
    const raw = new FakeMediaTrack();
    release(new FakeMediaStream([raw]));
    await opening;
    expect(raw.stop).toHaveBeenCalledOnce();
    expect(
      FakeRoom.instances[0]?.localParticipant.publishTrack,
    ).not.toHaveBeenCalled();
    expect(session.getState().connection).toBe("closed");
  });

  it.each(["granted", "denied", "disconnected"])(
    "honors an explicit replacement while the old permission result is pending: %s",
    async (result) => {
      let grant!: (value: FakeMediaStream) => void;
      let deny!: (error: Error) => void;
      browser.mediaDevices.getUserMedia.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            grant = resolve;
            deny = reject;
          }),
      );
      const replacement = new FakeMediaTrack({ deviceId: "mic-two" });
      browser.mediaDevices.getUserMedia.mockResolvedValueOnce(
        new FakeMediaStream([replacement]),
      );
      const session = createSession();
      await session.connect();
      const old = session.openMicrophone();
      session.updateSettings({ ...settings, inputDeviceId: "mic-two" });
      const next = session.openMicrophone();
      await flush();
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
      expect(session.getState().activeInputDeviceId).toBe("mic-two");
      if (result === "disconnected") await session.disconnect();
      const late = new FakeMediaTrack();
      if (result === "denied")
        deny(new DOMException("denied", "NotAllowedError"));
      else grant(new FakeMediaStream([late]));
      await Promise.all([old, next]);
      if (result !== "denied") expect(late.readyState).toBe("ended");
      expect(
        FakeRoom.instances[0]!.localParticipant.publishTrack,
      ).toHaveBeenCalledOnce();
      expect(session.getState()).toMatchObject({
        microphone: result === "disconnected" ? "off" : "transmitting",
        activeInputDeviceId: "mic-two",
        microphoneError: null,
      });
      expect(replacement.readyState).toBe(
        result === "disconnected" ? "ended" : "live",
      );
    },
  );

  it("does not emit a microphone frame if close happens during a delayed publish", async () => {
    let release!: () => void;
    FakeRoom.publishGate = new Promise((resolve) => {
      release = resolve;
    });
    const session = createSession();
    await session.connect();
    const opening = session.openMicrophone();
    await flush();
    expect(
      FakeRoom.instances[0]?.localParticipant.publishTrack,
    ).toHaveBeenCalledOnce();
    await session.closeMicrophone();
    release();
    await opening;
    expect(FakeLocalAudioTrack.instances[0]?.unmute).not.toHaveBeenCalled();
    expect(FakeLocalAudioTrack.instances[0]?.raw.readyState).toBe("ended");
    expect(session.getState().microphone).toBe("off");
  });

  it("ignores an old publish completing after a replacement was explicitly opened", async () => {
    const session = createSession();
    await session.connect();
    let release!: () => void;
    FakeRoom.publishGate = new Promise((resolve) => {
      release = resolve;
    });
    const old = session.openMicrophone();
    await flush();
    const previous = FakeLocalAudioTrack.instances[0]!;
    FakeRoom.publishGate = null;
    session.updateSettings({ ...settings, inputDeviceId: "mic-two" });
    expect(previous.raw.readyState).toBe("ended");
    browser.mediaDevices.getUserMedia.mockResolvedValueOnce(
      new FakeMediaStream([new FakeMediaTrack({ deviceId: "mic-two" })]),
    );
    const next = session.openMicrophone();
    await flush();
    release();
    await Promise.all([old, next]);
    expect(previous.unmute).not.toHaveBeenCalled();
    expect(FakeLocalAudioTrack.instances[1]!.raw.readyState).toBe("live");
    expect(FakeLocalAudioTrack.instances[1]!.unmute).toHaveBeenCalledOnce();
    expect(session.getState()).toMatchObject({
      microphone: "transmitting",
      activeInputDeviceId: "mic-two",
    });
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("does not publish a replacement microphone before prior unpublish completes", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    let release!: () => void;
    const room = FakeRoom.instances[0]!;
    room.localParticipant.unpublishTrack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const closing = session.closeMicrophone();
    await flush();
    expect(FakeLocalAudioTrack.instances[0]!.raw.readyState).toBe("ended");
    const opening = session.openMicrophone();
    try {
      await flush();
      expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await closing;
      await opening;
    }
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2);
    expect(session.getState().microphone).toBe("transmitting");
  });

  it("cancels a queued reopen while preserving immediate raw microphone stop", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    let release!: () => void;
    const room = FakeRoom.instances[0]!;
    room.localParticipant.unpublishTrack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const closing = session.closeMicrophone();
    expect(FakeLocalAudioTrack.instances[0]!.raw.readyState).toBe("ended");
    await flush();
    const opening = session.openMicrophone();
    await flush();
    const canceled = session.closeMicrophone();
    release();
    await Promise.all([closing, opening, canceled]);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(room.localParticipant.publishTrack).toHaveBeenCalledOnce();
    expect(session.getState().microphone).toBe("off");
  });

  it("honors only the latest explicit input change while waiting for an old sender to close", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    let release!: () => void;
    const room = FakeRoom.instances[0]!;
    room.localParticipant.unpublishTrack.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    session.updateSettings({ ...settings, inputDeviceId: "mic-two" });
    const skipped = session.openMicrophone();
    session.updateSettings({ ...settings, inputDeviceId: "mic-three" });
    browser.mediaDevices.getUserMedia.mockResolvedValueOnce(
      new FakeMediaStream([new FakeMediaTrack({ deviceId: "mic-three" })]),
    );
    const final = session.openMicrophone();
    await flush();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    release();
    await Promise.all([skipped, final]);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
    expect(browser.mediaDevices.getUserMedia.mock.calls.at(-1)).toMatchObject([
      { audio: { deviceId: { exact: "mic-three" } }, video: false },
    ]);
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2);
    expect(session.getState()).toMatchObject({
      microphone: "transmitting",
      activeInputDeviceId: "mic-three",
    });
  });

  it("aborts credential loading without touching audio before a late response", async () => {
    let release!: (value: { url: string; token: string }) => void;
    let signal: AbortSignal | null = null;
    const session = createSession({
      getCredentials: (value) => {
        signal = value;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const connecting = session.connect();
    await flush();
    await session.disconnect();
    expect((signal as unknown as AbortSignal).aborted).toBe(true);
    release({ url: "wss://late.invalid", token: "late-secret" });
    await connecting;
    expect(FakeRoom.instances).toHaveLength(0);
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  it("does not create an audio context when the voice service refuses credentials", async () => {
    const session = createSession({
      getCredentials: () => Promise.reject(new Error("Service unavailable")),
    });
    await session.connect();
    expect(session.getState().connection).toBe("error");
    expect(FakeRoom.instances).toHaveLength(0);
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });

  it("remains closed if a delayed connect resolves after cleanup", async () => {
    let release!: () => void;
    FakeRoom.connectGate = new Promise((resolve) => {
      release = resolve;
    });
    const session = createSession();
    const connecting = session.connect();
    await flush();
    await session.disconnect();
    release();
    await connecting;
    expect(session.getState().connection).toBe("closed");
    expect(FakeAudioContext.instances[0]?.close).toHaveBeenCalledOnce();
    expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });

  it("keeps the same microphone live and sending on blur, tab switch and return", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    const track = FakeLocalAudioTrack.instances[0]!;
    const gate = FakeAudioContext.instances[0]!.gains[3]!.gain;
    browser.window.dispatchEvent(new Event("blur"));
    visibility("hidden");
    browser.mediaDevices.dispatchEvent(new Event("devicechange"));
    await flush();
    expect(browser.mediaDevices.enumerateDevices).not.toHaveBeenCalled();
    expect(gate.value).toBe(1);
    expect(track.raw.enabled).toBe(true);
    expect(track.raw.readyState).toBe("live");
    expect(session.getState().microphone).toBe("transmitting");
    visibility("visible");
    await flush();
    expect(browser.mediaDevices.enumerateDevices).toHaveBeenCalledOnce();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(track.mute).toHaveBeenCalledOnce(); // Initial closed publication only.
    expect(track.unmute).toHaveBeenCalledOnce();
    expect(track.raw.stop).not.toHaveBeenCalled();
    expect(gate.value).toBe(1);
  });

  it("resumes a suspended audio context on window focus even when the tab stayed visible", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    const context = FakeAudioContext.instances[0]!;
    browser.window.dispatchEvent(new Event("blur"));
    context.state = "suspended";
    context.dispatchEvent(new Event("statechange"));
    expect(session.getState()).toMatchObject({
      microphone: "transmitting",
      microphoneIssue: "interrupted",
      localMicrophoneEnabled: false,
    });
    browser.window.dispatchEvent(new Event("focus"));
    await flush();
    expect(context.state).toBe("running");
    expect(session.getState().microphoneIssue).toBeNull();
    expect(session.getState().microphone).toBe("transmitting");
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "treats a frozen running render clock as an interruption, not a new capture (PTT %s)",
    async (ptt) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone(ptt);
      const context = FakeAudioContext.instances[0]!;
      const track = FakeLocalAudioTrack.instances[0]!;
      if (ptt) expect(session.setPushToTalkPressed(true)).toBe(true);
      await flush();
      expect(session.canRecaptureOnSourceChange()).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(session.getState().microphoneIssue).toBeNull();
      await vi.advanceTimersByTimeAsync(300);
      expect(context.state).toBe("running");
      expect(session.getState()).toMatchObject({
        microphone: ptt ? "armed" : "transmitting",
        output: "interrupted",
        microphoneIssue: "interrupted",
        inputLevel: 0,
        localMicrophoneEnabled: false,
      });
      expect(session.canRecaptureOnSourceChange()).toBe(false);
      expect(track.isMuted).toBe(ptt);
      expect(session.setPushToTalkPressed(true)).toBe(false);
      context.currentTime += 0.03;
      await vi.advanceTimersByTimeAsync(100);
      expect(session.getState().microphoneIssue).toBeNull();
      expect(track.isMuted).toBe(ptt);
      expect(track.unmute).toHaveBeenCalledOnce();
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it("does not count hidden time against the microphone clock or recapture from a hidden tab", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    const context = FakeAudioContext.instances[0]!;
    visibility("hidden");
    expect(session.canRecaptureOnSourceChange()).toBe(false);
    await vi.advanceTimersByTimeAsync(8000);
    context.resume.mockResolvedValue(undefined);
    visibility("visible");
    await vi.advanceTimersByTimeAsync(300);
    expect(session.getState().microphoneIssue).toBeNull();
    expect(session.canRecaptureOnSourceChange()).toBe(true);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "waits for SDK upstream recovery without unmuting or recapturing (PTT %s)",
    async (ptt) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone(ptt);
      const room = FakeRoom.instances[0]!;
      const track = Object.assign(FakeLocalAudioTrack.instances[0]!, {
        isUpstreamPaused: false,
      });
      reconnectParticipant(room, track);
      if (ptt) expect(session.setPushToTalkPressed(true)).toBe(true);
      await flush();
      const raw = Object.assign(track.raw, { muted: true });
      raw.dispatchEvent(new Event("mute"));
      await flush();
      track.isUpstreamPaused = true;
      raw.muted = false;
      raw.dispatchEvent(new Event("unmute"));
      expect(session.getState().microphoneIssue).toBe("recovering");
      expect(session.canRecaptureOnSourceChange()).toBe(false);
      expect(session.setPushToTalkPressed(true)).toBe(false);
      track.isUpstreamPaused = false;
      // The user still sees "recovering" until the next status refresh.
      expect(session.canRecaptureOnSourceChange()).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(session.getState().microphoneIssue).toBeNull();
      expect(session.canRecaptureOnSourceChange()).toBe(true);
      expect(track.isMuted).toBe(ptt);
      expect(track.unmute).toHaveBeenCalledOnce();
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
      if (ptt) expect(session.setPushToTalkPressed(true)).toBe(true);
    },
  );

  it("distinguishes a healthy listener from an interrupted publisher without cycling the microphone", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    const room = FakeRoom.instances[0]!;
    const track = FakeLocalAudioTrack.instances[0]!;
    const transport = {
      state: "connecting",
      iceTransport: { state: "checking" },
    };
    Object.assign(track, { sender: { transport } });
    const check = async (dtls: string, ice: string, issue: string | null) => {
      transport.state = dtls;
      transport.iceTransport.state = ice;
      await vi.advanceTimersByTimeAsync(100);
      expect(session.getState()).toMatchObject({
        connection: "connected",
        microphone: "transmitting",
        microphoneIssue: issue,
      });
    };
    await check("connecting", "checking", "connecting");
    await check("connected", "completed", null);
    await check("connected", "disconnected", "recovering");
    await check("connected", "failed", "unpublished");
    await check("closed", "closed", "unpublished");
    await check("connected", "connected", null);
    expect(room.localParticipant.publishTrack).toHaveBeenCalledOnce();
    expect(track.unmute).toHaveBeenCalledOnce();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it("reports system mute immediately and recovers only the same live, published sender", async () => {
    const onSpeakers = vi.fn();
    const session = createSession({ onSpeakers });
    await session.connect();
    await session.openMicrophone();
    const room = FakeRoom.instances[0]!;
    const track = FakeLocalAudioTrack.instances[0]!;
    const participant = Object.assign(reconnectParticipant(room, track), {
      isMicrophoneEnabled: true,
    });
    const raw = Object.assign(track.raw, { muted: false });
    const local = { identity: memberId };
    room.emit("activeSpeakersChanged", [local]);
    expect(onSpeakers).toHaveBeenLastCalledWith([memberId]);
    expect(session.getState().localMicrophoneEnabled).toBe(true);
    visibility("hidden");
    raw.muted = true;
    raw.dispatchEvent(new Event("mute"));
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
    expect(session.getState()).toMatchObject({
      microphone: "transmitting",
      microphoneIssue: "interrupted",
      localMicrophoneEnabled: false,
    });
    room.emit("activeSpeakersChanged", [local]);
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
    participant.audioTrackPublications.clear();
    raw.muted = false;
    raw.dispatchEvent(new Event("unmute"));
    expect(session.getState().microphoneIssue).toBe("unpublished");
    participant.audioTrackPublications.set("mic", { track });
    track.isMuted = true;
    room.emit("trackMuted");
    expect(session.getState().microphoneIssue).toBe("unpublished");
    track.isMuted = false;
    room.emit("trackUnmuted");
    expect(session.getState()).toMatchObject({
      microphoneIssue: null,
      localMicrophoneEnabled: true,
    });
    expect(raw.stop).not.toHaveBeenCalled();
    expect(track.unmute).toHaveBeenCalledOnce();
    expect(participant.publishTrack).toHaveBeenCalledOnce();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    await session.closeMicrophone();
    raw.muted = true;
    raw.dispatchEvent(new Event("mute"));
    expect(session.getState().microphoneIssue).toBeNull();
  });

  it.each(["muted", "unpublished", "reconnecting"] as const)(
    "does not grant a settings recapture for a %s microphone",
    async (issue) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone();
      const room = FakeRoom.instances[0]!;
      const track = FakeLocalAudioTrack.instances[0]!;
      const participant = reconnectParticipant(room, track);
      if (issue === "muted") Object.assign(track.raw, { muted: true });
      if (issue === "unpublished") participant.audioTrackPublications.clear();
      if (issue === "reconnecting") room.emit("reconnecting");
      // Recheck live state even if no mute / unpublish event arrived yet.
      expect(session.canRecaptureOnSourceChange()).toBe(false);
      session.updateSettings({ ...settings, inputDeviceId: "other" });
      await flush();
      expect(session.getState().microphone).toBe("off");
      expect(track.raw.readyState).toBe("ended");
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it("does not cancel a pending permission request because its previous device disappeared", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    await session.closeMicrophone();
    let release!: (value: FakeMediaStream) => void;
    browser.mediaDevices.getUserMedia.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    browser.mediaDevices.enumerateDevices.mockResolvedValue([
      { kind: "audioinput", deviceId: "mic-two" },
    ]);
    const opening = session.openMicrophone();
    browser.mediaDevices.dispatchEvent(new Event("devicechange"));
    await flush();
    release(new FakeMediaStream([new FakeMediaTrack({ deviceId: "mic-two" })]));
    await opening;
    expect(session.getState()).toMatchObject({
      microphone: "transmitting",
      activeInputDeviceId: "mic-two",
    });
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("retains a manual request across permission-prompt blur and a hidden publish", async () => {
    const session = createSession();
    await session.connect();
    const opening = session.openMicrophone();
    browser.window.dispatchEvent(new Event("blur"));
    visibility("hidden");
    await opening;
    expect(session.getState().microphone).toBe("transmitting");
    expect(FakeAudioContext.instances[0]!.gains[3]!.gain.value).toBe(1);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it("stops capture synchronously on pagehide, including during input identification", async () => {
    const raw = new FakeMediaTrack({ deviceId: "default", groupId: "usb" });
    browser.mediaDevices.getUserMedia.mockResolvedValue(
      new FakeMediaStream([raw]),
    );
    let release!: () => void;
    browser.mediaDevices.enumerateDevices.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    );
    const session = createSession();
    await session.connect();
    const opening = session.openMicrophone();
    await flush();
    browser.window.dispatchEvent(new Event("pagehide"));
    expect(raw.readyState).toBe("ended");
    release();
    await opening;
    await flush();
    expect(
      FakeRoom.instances[0]!.localParticipant.publishTrack,
    ).not.toHaveBeenCalled();
    expect(session.getState().connection).toBe("closed");
  });

  it("stays in voice on a cancelled exit but stops on pagehide even before RTC teardown", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    expect(FakeRoom.instances[0]!.options).toMatchObject({
      disconnectOnPageLeave: false,
      singlePeerConnection: false,
    });
    const leave = new Event("beforeunload", { cancelable: true });
    leave.preventDefault();
    browser.window.dispatchEvent(leave);
    expect(FakeLocalAudioTrack.instances[0]!.raw.readyState).toBe("live");
    browser.window.dispatchEvent(new Event("pagehide"));
    expect(FakeLocalAudioTrack.instances[0]!.raw.readyState).toBe("ended");
    visibility("visible");
    await flush();
    expect(session.getState()).toMatchObject({
      connection: "closed",
      microphone: "off",
    });
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it("keeps the existing capture on transient reconnect but never reopens after a mode change", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    FakeRoom.instances[0]?.emit("signalReconnecting");
    FakeRoom.instances[0]?.emit("reconnecting");
    await flush();
    reconnectParticipant(
      FakeRoom.instances[0]!,
      FakeLocalAudioTrack.instances[0],
    );
    FakeRoom.instances[0]?.emit("reconnected");
    expect(session.getState()).toMatchObject({
      connection: "connected",
      microphone: "transmitting",
    });
    expect(FakeLocalAudioTrack.instances[0]!.raw.readyState).toBe("live");
    expect(FakeAudioContext.instances[0]!.gains[3]!.gain.value).toBe(1);
    session.updateSettings({ ...settings, mode: "original" });
    visibility("visible");
    await flush();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(session.getState().microphone).toBe("off");
  });

  it("does not leave the gate muted when publish settles during reconnect", async () => {
    let release!: () => void;
    FakeRoom.publishGate = new Promise((resolve) => {
      release = resolve;
    });
    const session = createSession();
    await session.connect();
    const opening = session.openMicrophone();
    await flush();
    const room = FakeRoom.instances[0]!;
    room.emit("reconnecting");
    release();
    await opening;
    reconnectParticipant(room, FakeLocalAudioTrack.instances[0]);
    room.emit("reconnected");
    await flush();
    expect(session.getState().microphone).toBe("transmitting");
    expect(FakeAudioContext.instances[0]!.gains[3]!.gain.value).toBe(1);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(room.localParticipant.publishTrack).toHaveBeenCalledOnce();
  });

  it("waits for a pending initial publish before checking the reconnect registry", async () => {
    let release!: () => void;
    FakeRoom.publishGate = new Promise((resolve) => {
      release = resolve;
    });
    const session = createSession();
    await session.connect();
    const opening = session.openMicrophone();
    await flush();
    const room = FakeRoom.instances[0]!;
    const participant = reconnectParticipant(room);
    room.emit("reconnecting");
    room.emit("reconnected");
    await flush();
    expect(participant.publishTrack).toHaveBeenCalledOnce();
    participant.audioTrackPublications.set("pending", {
      track: FakeLocalAudioTrack.instances[0],
    });
    release();
    await opening;
    await flush();
    expect(session.getState().microphone).toBe("transmitting");
    expect(participant.publishTrack).toHaveBeenCalledOnce();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "repairs a lost publication once with the original track, without re-capturing (PTT %s)",
    async (ptt) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone(ptt);
      const room = FakeRoom.instances[0]!;
      const track = FakeLocalAudioTrack.instances[0]!;
      if (ptt) session.setPushToTalkPressed(true);
      await flush();
      const gate = FakeAudioContext.instances[0]!.gains[3]!.gain;
      expect(gate.value).toBe(1);
      room.emit("reconnecting");
      const participant = reconnectParticipant(room);
      let finish!: () => void;
      participant.publishTrack.mockImplementationOnce(
        (local) =>
          new Promise((resolve) => {
            finish = () => {
              participant.audioTrackPublications.set("restored", {
                track: local,
              });
              resolve();
            };
          }),
      );
      room.emit("reconnected");
      room.emit("reconnected");
      await flush();
      expect(participant.publishTrack).toHaveBeenCalledTimes(2);
      expect(participant.publishTrack.mock.calls[1]).toEqual(
        participant.publishTrack.mock.calls[0],
      );
      expect(gate.value).toBe(0);
      expect(session.getState()).toMatchObject({
        connection: "connected",
        microphoneIssue: "recovering",
        localMicrophoneEnabled: false,
      });
      expect(session.canRecaptureOnSourceChange()).toBe(false);
      if (ptt) expect(session.setPushToTalkPressed(true)).toBe(false);
      finish();
      await flush();
      expect(session.getState().microphoneIssue).toBeNull();
      expect(gate.value).toBe(ptt ? 0 : 1);
      expect(track.isMuted).toBe(ptt);
      expect(track.raw.readyState).toBe("live");
      expect(session.getState().microphone).toBe(
        ptt ? "armed" : "transmitting",
      );
      if (ptt) session.setPushToTalkPressed(true);
      await flush();
      expect(gate.value).toBe(1);
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "rejected",
    "missing",
    "revoked",
    "disabled",
    "ended",
    "other-track",
  ])(
    "stops and explains an unrecoverable publication on reconnect: %s",
    async (reason) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone();
      const room = FakeRoom.instances[0]!;
      const track = FakeLocalAudioTrack.instances[0]!;
      room.emit("reconnecting");
      const participant = reconnectParticipant(room);
      if (reason === "rejected")
        participant.publishTrack.mockRejectedValueOnce(new Error("private"));
      if (reason === "revoked") participant.permissions.canPublish = false;
      if (reason === "disabled") track.raw.enabled = false;
      if (reason === "ended") track.raw.stop();
      if (reason === "other-track")
        participant.audioTrackPublications.set("other", { track: {} });
      room.emit("reconnected");
      await flush();
      room.emit("reconnected");
      await flush();
      expect(session.getState()).toMatchObject({
        connection: "connected",
        microphone: "off",
      });
      expect(session.getState().microphoneError).toContain("重连");
      expect(track.raw.readyState).toBe("ended");
      expect(participant.publishTrack).toHaveBeenCalledTimes(
        reason === "rejected" || reason === "missing" ? 2 : 1,
      );
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it.each(["manual", "ended", "disconnected"])(
    "never restores a stale sender after %s during republish",
    async (reason) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone();
      const room = FakeRoom.instances[0]!;
      const track = FakeLocalAudioTrack.instances[0]!;
      room.emit("reconnecting");
      const participant = reconnectParticipant(room);
      let release!: () => void;
      participant.publishTrack.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      room.emit("reconnected");
      await flush();
      expect(participant.publishTrack).toHaveBeenCalledTimes(2);
      if (reason === "manual") void session.closeMicrophone();
      else if (reason === "ended") track.raw.dispatchEvent(new Event("ended"));
      else room.emit("disconnected");
      expect(track.raw.readyState).toBe("ended");
      participant.audioTrackPublications.set("late", { track });
      release();
      await flush();
      expect(session.getState().microphone).toBe("off");
      expect(session.getState().microphoneError ?? "").not.toContain("重连");
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
      expect(FakeAudioContext.instances[0]!.gains[3]!.gain.value).toBe(0);
    },
  );

  it.each(["manual", "ended", "disconnected"])(
    "never revives a microphone stopped during reconnect: %s",
    async (reason) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone();
      const room = FakeRoom.instances[0]!;
      const raw = FakeLocalAudioTrack.instances[0]!.raw;
      room.emit("reconnecting");
      if (reason === "manual") void session.closeMicrophone();
      else if (reason === "ended") raw.dispatchEvent(new Event("ended"));
      else room.emit("disconnected");
      expect(raw.readyState).toBe("ended");
      room.emit("reconnected");
      visibility("visible");
      await flush();
      expect(session.getState().microphone).toBe("off");
      if (reason === "ended")
        expect(session.getState().microphoneError).toContain("系统中断");
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it("relaxes only format constraints once, and never adds voiceIsolation", async () => {
    browser.mediaDevices.getUserMedia.mockRejectedValueOnce(
      new DOMException("unsupported format", "OverconstrainedError"),
    );
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenLastCalledWith({
      video: false,
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    expect(
      JSON.stringify(browser.mediaDevices.getUserMedia.mock.calls),
    ).not.toContain("voiceIsolation");
  });

  it("routes before connecting, retries only on request and never alters microphone capture", async () => {
    const select = vi.spyOn(VoiceAudioGraph.prototype, "setOutputDevice");
    try {
      const session = createSession({
        settings: { ...settings, outputDeviceId: "headphones" },
      });
      await session.connect();
      await flush();
      expect(select).toHaveBeenCalledWith("headphones");
      expect(select.mock.invocationCallOrder[0]!).toBeLessThan(
        FakeRoom.instances[0]!.connect.mock.invocationCallOrder[0]!,
      );
      expect(session.getState().sink).toBe("unsupported");
      await session.openMicrophone();
      const next = { ...settings, outputDeviceId: "speakers" };
      session.updateSettings(next);
      session.updateSettings({ ...next, masterVolume: 70 });
      expect(select).toHaveBeenCalledTimes(2);
      await session.retryOutputDevice();
      expect(select).toHaveBeenCalledTimes(3);
      expect(select).toHaveBeenLastCalledWith("speakers");
      session.updateSettings(settings);
      await flush();
      expect(select).toHaveBeenLastCalledWith("");
      expect(session.getState()).toMatchObject({
        sink: "default",
        microphone: "transmitting",
      });
      expect(FakeLocalAudioTrack.instances[0]!.raw.readyState).toBe("live");
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    } finally {
      select.mockRestore();
    }
  });

  it("does not mistake rejected audio unlock for connection failure", async () => {
    const session = createSession();
    await session.connect();
    FakeAudioContext.instances[0]!.state = "suspended";
    FakeAudioContext.instances[0]!.resume.mockRejectedValue(
      new DOMException("gesture", "NotAllowedError"),
    );
    await session.enableAudio();
    expect(session.getState().connection).toBe("connected");
    expect(["awaiting-gesture", "interrupted"]).toContain(
      session.getState().output,
    );
    expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });

  it("does not hide blocked remote decoder playout behind an advancing AudioContext", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    FakeRoom.instances[0]!.emit(
      "trackSubscribed",
      {
        kind: "audio",
        mediaStreamTrack: new FakeMediaTrack(),
        getRTCStatsReport: () => Promise.resolve(undefined),
      },
      { trackSid: "remote-track", source: "microphone" },
      { identity: `v2:${otherId}:${deviceId}:1` },
    );
    const playback = FakeAudioElement.instances[0]!;
    playback.play.mockRejectedValue(
      new DOMException("gesture", "NotAllowedError"),
    );
    await session.enableAudio();
    for (let i = 0; i < 4; i++) {
      FakeAudioContext.instances[0]!.currentTime += 0.25;
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(session.getState().connection).toBe("connected");
    expect(session.getState().output).toBe("awaiting-gesture");
    expect(session.getState().microphoneIssue).toBeNull();
    playback.play.mockResolvedValue(undefined);
    await session.enableAudio();
    expect(session.getState().output).toBe("running");
    expect(playback.muted && playback.volume === 0).toBe(true);
  });

  it("releases twenty room sessions without accumulating live contexts or locks", async () => {
    for (let index = 0; index < 20; index++) {
      const session = createSession();
      await session.connect();
      await session.openMicrophone();
      await session.disconnect();
    }
    expect(FakeAudioContext.instances).toHaveLength(20);
    expect(
      FakeAudioContext.instances.every(
        (context) =>
          context.state === "closed" && context.close.mock.calls.length === 1,
      ),
    ).toBe(true);
    expect(
      FakeLocalAudioTrack.instances.every(
        (track) => track.raw.readyState === "ended",
      ),
    ).toBe(true);
    expect(browser.locks.held.size).toBe(0);
  });

  it("shares one disconnect completion until the room, graph and Web Lock are all released", async () => {
    const session = createSession();
    await session.connect();
    let finish!: () => void;
    FakeRoom.instances[0]!.disconnect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = session.disconnect();
    const second = session.disconnect();
    expect(second).toBe(first);
    await flush();
    expect(browser.locks.held.size).toBe(1);
    expect(FakeAudioContext.instances[0]?.close).not.toHaveBeenCalled();
    finish();
    await second;
    expect(browser.locks.held.size).toBe(0);
    expect(FakeAudioContext.instances[0]?.close).toHaveBeenCalledOnce();
    expect(session.disconnect()).toBe(first);
  });

  it("silences remote output before waiting for slow microphone unpublish and RTC disconnect", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    const room = FakeRoom.instances[0]!;
    let unpublish!: () => void;
    let disconnect!: () => void;
    room.localParticipant.unpublishTrack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          unpublish = resolve;
        }),
    );
    room.disconnect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          disconnect = resolve;
        }),
    );
    const leaving = session.disconnect();
    expect(FakeAudioContext.instances[0]!.gains[1]!.gain.value).toBe(0);
    expect(FakeLocalAudioTrack.instances[0]!.raw.readyState).toBe("ended");
    await flush();
    expect(FakeAudioContext.instances[0]!.state).not.toBe("closed");
    expect(browser.locks.held.size).toBe(1);
    unpublish();
    await flush();
    expect(FakeAudioContext.instances[0]!.gains[1]!.gain.value).toBe(0);
    expect(browser.locks.held.size).toBe(1);
    disconnect();
    await leaving;
    expect(FakeAudioContext.instances[0]!.state).toBe("closed");
    expect(browser.locks.held.size).toBe(0);
  });

  it("retains the last confirmed input for an off microphone's remembered slider until selection changes", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    await session.closeMicrophone();
    expect(session.getState()).toMatchObject({
      microphone: "off",
      activeInputDeviceId: "mic-one",
    });
    session.updateSettings({ ...settings, inputDeviceId: "mic-two" });
    expect(session.getState().activeInputDeviceId).toBe("");
  });

  it("public disconnect also waits for cleanup already started by an RTC disconnect event", async () => {
    const session = createSession();
    await session.connect();
    let finish!: () => void;
    FakeRoom.instances[0]!.disconnect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    FakeRoom.instances[0]!.emit("disconnected");
    await flush();
    let finished = false;
    const disposing = session.disconnect().then(() => {
      finished = true;
    });
    await flush();
    expect(finished).toBe(false);
    expect(browser.locks.held.size).toBe(1);
    finish();
    await disposing;
    expect(FakeAudioContext.instances[0]?.close).toHaveBeenCalledOnce();
    expect(browser.locks.held.size).toBe(0);
  });

  it("forgets an unplugged remembered input even when not currently capturing", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    await session.closeMicrophone();
    browser.mediaDevices.enumerateDevices.mockResolvedValue([]);
    browser.mediaDevices.dispatchEvent(new Event("devicechange"));
    await flush();
    expect(session.getState()).toMatchObject({
      microphone: "off",
      activeInputDeviceId: "",
    });
  });
});

describe("push-to-talk", () => {
  function release(source: string | number) {
    const event =
      typeof source === "number"
        ? Object.assign(new Event("pointerup"), { pointerId: source })
        : Object.assign(new Event("keyup"), { code: source });
    browser.window.dispatchEvent(event);
  }

  it.each([
    ["Space", 3],
    ["Space", "Enter"],
    ["Enter", "Space"],
    ["NumpadEnter", "Enter"],
    [0, "Space"],
    [2, "Enter"],
    [3, 4],
  ] as const)(
    "only %s owns the turn when interleaved with %s",
    async (owner, other) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone(true);
      const track = FakeLocalAudioTrack.instances[0]!;
      const gate = FakeAudioContext.instances[0]!.gains[3]!.gain;
      expect(session.setPushToTalkPressed(true, false, owner)).toBe(true);
      // Even a second down before the first unmute settles must not take over.
      expect(session.setPushToTalkPressed(true, false, other)).toBe(false);
      release(other);
      await flush();
      expect(session.getState().microphone).toBe("transmitting");
      release(other);
      expect(session.setPushToTalkPressed(false, false, other)).toBe(false);
      await flush();
      expect(gate.value).toBe(1);
      expect(track.isMuted).toBe(false);
      expect(session.setPushToTalkPressed(true, false, other)).toBe(false);
      release(owner);
      expect(gate.value).toBe(0);
      await flush();
      expect(track.isMuted).toBe(true);
      expect(session.getState().microphone).toBe("armed");

      // A fresh press works; a late duplicate from the previous turn is inert.
      expect(session.setPushToTalkPressed(true, false, other)).toBe(true);
      release(owner);
      await flush();
      expect(gate.value).toBe(1);
      release(other);
      await flush();
      expect(track.isMuted).toBe(true);
    },
  );

  it.each(["pointerup", "lostpointercapture", "pointercancel"] as const)(
    "only a real pointerup drains buffered speech, including implicit capture loss (%s)",
    async (event) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone(true);
      const track = FakeLocalAudioTrack.instances[0]!;
      const ctx = FakeAudioContext.instances[0]!;
      ctx.state = "running";
      const buffered = vi
        .spyOn(SpeechLine.prototype, "hasBufferedSpeech", "get")
        .mockReturnValue(true);
      const dispatch = (type: string, pointerId: number) =>
        browser.window.dispatchEvent(
          Object.assign(new Event(type), { pointerId }),
        );
      try {
        session.setPushToTalkPressed(true, false, 12);
        await flush();
        dispatch("lostpointercapture", 13);
        expect(ctx.gains[3]!.gain.value).toBe(1);
        dispatch(event, 12);
        dispatch("lostpointercapture", 12);
        expect(ctx.gains[4]!.gain.value).toBe(0);
        expect(ctx.gains[3]!.gain.writes.at(-1)).toMatchObject({
          value: 0,
          at: ctx.currentTime + (event === "pointerup" ? 0.065 : 0),
        });
        await flush();
        expect(track.isMuted).toBe(event !== "pointerup");
        await vi.advanceTimersByTimeAsync(70);
        expect(track.isMuted).toBe(true);
      } finally {
        buffered.mockRestore();
      }
    },
  );

  it.each(["release", "blur", "hide", "suspend", "repress", "mute"] as const)(
    "gates new samples immediately and never revives a buffered turn after %s",
    async (action) => {
      const buffered = vi
        .spyOn(SpeechLine.prototype, "hasBufferedSpeech", "get")
        .mockReturnValue(true);
      try {
        const session = createSession();
        await session.connect();
        await session.openMicrophone(true);
        const track = FakeLocalAudioTrack.instances[0]!;
        const ctx = FakeAudioContext.instances[0]!;
        ctx.state = "running";
        const input = ctx.gains[4]!.gain;
        const output = ctx.gains[3]!.gain;
        session.setPushToTalkPressed(true);
        await flush();
        expect(input.value).toBe(1);
        session.setPushToTalkPressed(false, true);
        session.setPushToTalkPressed(false, true);
        expect(input.writes.at(-1)).toEqual({
          kind: "set",
          value: 0,
          at: ctx.currentTime,
        });
        expect(output.writes.at(-1)).toEqual({
          kind: "set",
          value: 0,
          at: ctx.currentTime + 0.065,
        });
        expect(session.getState().microphone).toBe("armed");
        expect(track.isMuted).toBe(false);
        await vi.advanceTimersByTimeAsync(20);
        if (action === "blur") browser.window.dispatchEvent(new Event("blur"));
        if (action === "hide") visibility("hidden");
        if (action === "suspend") {
          ctx.state = "suspended";
          ctx.dispatchEvent(new Event("statechange"));
        }
        if (action === "mute")
          session.updateSettings({ ...settings, microphoneGain: 0 });
        if (action === "repress") session.setPushToTalkPressed(true);
        await flush();
        if (action !== "repress" && action !== "release")
          expect(output.writes.at(-1)).toEqual({
            kind: "set",
            value: 0,
            at: ctx.currentTime,
          });
        if (action === "mute") session.updateSettings(settings);
        if (action === "suspend" || action === "blur" || action === "hide")
          expect(track.isMuted).toBe(true);
        if (action === "release") expect(track.isMuted).toBe(false);
        await vi.advanceTimersByTimeAsync(70);
        expect(track.isMuted).toBe(action !== "repress");
        expect(input.value).toBe(action === "repress" ? 1 : 0);
        expect(output.value).toBe(action === "repress" ? 1 : 0);
      } finally {
        buffered.mockRestore();
      }
    },
  );
  it("always releases Space even when a different control already consumed keyup", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone(true);
    session.setPushToTalkPressed(true);
    await flush();
    expect(session.getState().microphone).toBe("transmitting");

    const release = Object.assign(new Event("keyup", { cancelable: true }), {
      code: "Space",
      shiftKey: true,
      isComposing: true,
    });
    release.preventDefault();
    browser.window.dispatchEvent(release);
    await flush();
    expect(session.getState().microphone).toBe("armed");
    expect(FakeLocalAudioTrack.instances[0]?.isMuted).toBe(true);
  });

  it("distinguishes PTT standby from a real interruption and requires a fresh press", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone(true);
    const track = FakeLocalAudioTrack.instances[0]!;
    const raw = Object.assign(track.raw, { muted: false });
    expect(raw.enabled).toBe(false);
    expect(session.getState().microphoneIssue).toBeNull();
    expect(session.setPushToTalkPressed(true)).toBe(true);
    await flush();
    raw.muted = true;
    raw.dispatchEvent(new Event("mute"));
    await flush();
    expect(session.getState()).toMatchObject({
      microphone: "armed",
      microphoneIssue: "interrupted",
    });
    expect(session.setPushToTalkPressed(true)).toBe(false);
    raw.muted = false;
    raw.dispatchEvent(new Event("unmute"));
    await flush();
    expect(track.isMuted).toBe(true);
    expect(session.getState().microphoneIssue).toBeNull();
    expect(session.setPushToTalkPressed(true)).toBe(true);
    await flush();
    expect(track.isMuted).toBe(false);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it("requires explicit arming; release and blur leave the same microphone armed", async () => {
    const session = createSession();
    await session.connect();
    session.setPushToTalkPressed(true);
    expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    await session.openMicrophone(true);
    expect(session.getState().microphone).toBe("armed");
    const track = FakeLocalAudioTrack.instances[0]!;
    expect(track.isMuted).toBe(true);
    session.setPushToTalkPressed(true);
    await flush();
    expect(session.getState().microphone).toBe("transmitting");
    session.setPushToTalkPressed(false);
    await flush();
    expect(session.getState().microphone).toBe("armed");
    expect(track.raw.readyState).toBe("live");
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    browser.window.dispatchEvent(new Event("blur"));
    await flush();
    expect(track.raw.readyState).toBe("live");
    expect(session.getState().microphone).toBe("armed");
  });

  it.each(["blur", "hidden", "reconnecting"])(
    "immediately stops sending on %s and requires a fresh press",
    async (event) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone(true);
      const track = FakeLocalAudioTrack.instances[0]!;
      const gate = FakeAudioContext.instances[0]!.gains[3]!.gain;
      session.setPushToTalkPressed(true);
      await flush();
      expect(gate.value).toBe(1);
      if (event === "blur") browser.window.dispatchEvent(new Event("blur"));
      else if (event === "hidden") visibility("hidden");
      else FakeRoom.instances[0]!.emit(event);
      expect(gate.value).toBe(0);
      if (event !== "blur") session.setPushToTalkPressed(true);
      await flush();
      expect(track.isMuted).toBe(true);
      expect(track.raw.readyState).toBe("live");
      expect(session.getState().microphone).toBe("armed");
      if (event === "reconnecting") {
        reconnectParticipant(FakeRoom.instances[0]!, track);
        FakeRoom.instances[0]!.emit("reconnected");
      }
      visibility("visible");
      await flush();
      expect(gate.value).toBe(0);
      session.setPushToTalkPressed(true);
      await flush();
      expect(gate.value).toBe(1);
      expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it.each(["release", "blur", "hidden"])(
    "a delayed unmute cannot send after %s",
    async (event) => {
      const session = createSession();
      await session.connect();
      await session.openMicrophone(true);
      const track = FakeLocalAudioTrack.instances[0]!;
      let release!: (value: FakeLocalAudioTrack) => void;
      track.unmute.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      session.setPushToTalkPressed(true);
      await flush();
      if (event === "release") session.setPushToTalkPressed(false);
      else if (event === "blur")
        browser.window.dispatchEvent(new Event("blur"));
      else visibility("hidden");
      release(track);
      await flush();
      expect(session.getState().microphone).toBe("armed");
      expect(FakeAudioContext.instances[0]?.gains[3]?.gain.value).toBe(0);
      expect(track.isMuted).toBe(true);
    },
  );
});

describe("one-click channel sharing owns its exact audio track", () => {
  async function fixture(source: "tab" | "application" = "tab") {
    const session = createSession();
    await session.connect();
    const room = FakeRoom.instances.at(-1)!;
    const audio = Object.assign(new FakeMediaTrack({ channelCount: 2 }), {
      label: source === "tab" ? "Tab audio" : "Application Audio",
      muted: false,
    });
    vi.mocked(captureChannelAudio).mockResolvedValue({
      audio: audio as unknown as MediaStreamTrack,
      source,
    });
    const publication = {
      source: "screen_share_audio",
      track: { mediaStreamTrack: audio },
      isMuted: false,
      isUpstreamPaused: false,
    };
    const publish = vi.fn((track: unknown, _options: unknown) => {
      void _options;
      if (!(track instanceof FakeMediaTrack) || track === audio)
        return Promise.resolve(undefined);
      Object.assign(publication.track, { mediaStreamTrack: track });
      return Promise.resolve(publication);
    });
    Object.assign(room.localParticipant, { publishTrack: publish });
    return {
      session,
      room,
      audio,
      publication,
      publish,
      remove: room.localParticipant.unpublishTrack,
    };
  }

  it("keeps the stereo send fader independent and never replaces a silent track", async () => {
    const { session, publish, publication, remove, audio } = await fixture();
    session.updateSettings({ ...settings, shareGain: 0 });
    await session.startAudioShare();
    const ctx = FakeAudioContext.instances[0]!;
    const sendGain = ctx.gains.at(-1)!;
    const outgoing = publication.track.mediaStreamTrack;
    expect(outgoing).not.toBe(audio);
    expect(sendGain.gain.writes[1]).toMatchObject({ kind: "set", value: 0 });
    expect(ctx.compressors).toHaveLength(1);
    expect(ctx.destinations.at(-1)?.channelCount).toBe(2);
    expect(sendGain.connections).toEqual([ctx.destinations.at(-1)]);
    session.updateSettings({ ...settings, shareGain: 100 });
    expect(sendGain.gain.value).toBe(0); // A passive update cannot lift a live mute.
    for (const n of [100, 200, 50, 0, 101]) {
      session.setShareGain(n);
      session.updateSettings({
        ...settings,
        shareGain: n,
        masterVolume: 0,
        microphoneGain: 0,
      });
      expect(sendGain.gain.value).toBeCloseTo(n / 100);
      expect(outgoing.enabled).toBe(true);
      expect(audio.readyState).toBe("live");
      expect(session.getState().audioShare).toBe("live");
    }
    expect(publish).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    expect(session.getState().activeShareGain).toBe(101);
    outgoing.dispatchEvent(new Event("ended"));
    expect(audio.readyState).toBe("ended");
    expect(session.getState().activeShareGain).toBeNull();
    expect(remove).toHaveBeenCalledExactlyOnceWith(outgoing);
    expect(sendGain.connections).toHaveLength(0);
    expect(ctx.state).toBe("running");
  });

  it("keeps shared audio and the microphone live as ordinary participants join and leave", async () => {
    const { session, room, audio } = await fixture();
    const listener = { identity: "listener" };
    room.remoteParticipants.set(listener.identity, listener);
    await session.openMicrophone();
    await session.startAudioShare();
    const next = { identity: "another" };
    room.remoteParticipants.set(next.identity, next);
    room.emit("participantConnected", next);
    room.remoteParticipants.delete(listener.identity);
    room.emit("participantDisconnected", listener);
    expect(audio.readyState).toBe("live");
    expect(session.getState()).toMatchObject({
      audioShare: "live",
      microphone: "transmitting",
      audioShareError: null,
    });
  });

  it.each(["application", "tab"] as const)(
    "publishes a silent %s immediately, tolerating browser mute until manual stop",
    async (source) => {
      const { session, audio, publish, publication, remove } =
        await fixture(source);
      const context = FakeAudioContext.instances[0]!;
      const meterCount = context.analysers.length;
      audio.muted = true;
      await session.startAudioShare();
      expect(session.getState()).toMatchObject({
        audioShare: "live",
        audioShareSource: source,
      });
      expect(context.analysers).toHaveLength(meterCount);
      session.cancelPendingShare();
      visibility("hidden");
      audio.dispatchEvent(new Event("mute"));
      publication.isUpstreamPaused = true;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(audio.readyState).toBe("live");
      expect(session.getState().audioShare).toBe("live");
      audio.muted = false;
      audio.dispatchEvent(new Event("unmute"));
      await vi.advanceTimersByTimeAsync(2100);
      expect(session.getState().audioShare).toBe("live");
      publication.isUpstreamPaused = false;
      await vi.advanceTimersByTimeAsync(2_100);
      expect(session.getState().audioShare).toBe("live");
      expect(publish).toHaveBeenCalledOnce();
      expect(remove).not.toHaveBeenCalled();
      expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
      session.stopAudioShare();
      expect(remove).toHaveBeenCalledWith(publication.track.mediaStreamTrack);
      expect(publication.track.mediaStreamTrack.readyState).toBe("ended");
      expect(audio.readyState).toBe("ended");
      expect(session.getState()).toMatchObject({
        audioShare: "idle",
        audioShareSource: null,
      });
    },
  );

  it.each(["system", "mono", "ended", "disabled"])(
    "rechecks a %s track before publishing and during capture",
    async (change) => {
      for (const live of [false, true]) {
        const { session, audio, publish } = await fixture("application");
        if (live) await session.startAudioShare();
        if (change === "system") audio.label = "System Audio";
        if (change === "mono") audio.settings.channelCount = 1;
        if (change === "ended") audio.readyState = "ended";
        if (change === "disabled") audio.enabled = false;
        if (live) await vi.advanceTimersByTimeAsync(2_100);
        else await session.startAudioShare();
        expect(session.getState().audioShare).toBe("idle");
        expect(audio.readyState).toBe("ended");
        expect(publish).toHaveBeenCalledTimes(live ? 1 : 0);
        await session.disconnect();
      }
    },
  );

  it("does not use getUserMedia, microphone modes or PTT gates to start, mute or stop a share", async () => {
    const { session, publish, remove, audio, publication } = await fixture();
    await Promise.all([session.startAudioShare(), session.startAudioShare()]);
    expect(captureChannelAudio).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      publication.track.mediaStreamTrack,
      expect.objectContaining({
        source: "screen_share_audio",
        forceStereo: true,
        red: false,
        dtx: false,
        audioPreset: { maxBitrate: 128000, priority: "medium" },
      }),
    );
    expect(browser.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(session.getState()).toMatchObject({
      audioShare: "live",
      microphone: "off",
    });
    await session.openMicrophone(true);
    session.setPushToTalkPressed(true);
    await flush();
    browser.window.dispatchEvent(new Event("blur"));
    expect(session.getState().microphone).toBe("armed");
    expect(audio.enabled).toBe(true);
    await session.closeMicrophone();
    expect(audio.readyState).toBe("live");
    expect(remove).not.toHaveBeenCalledWith(publication.track.mediaStreamTrack);
    await session.openMicrophone(false);
    session.stopAudioShare();
    expect(audio.readyState).toBe("ended");
    expect(remove).toHaveBeenCalledWith(publication.track.mediaStreamTrack);
    expect(session.getState()).toMatchObject({
      audioShare: "idle",
      microphone: "transmitting",
    });
  });

  it.each([
    "reconnecting",
    "signalReconnecting",
    "offline",
    "pagehide",
    "trackMuted",
    "ended",
    "logout",
    "localTrackUnpublished",
    "paused",
    "handoff",
  ])("does not restore sharing after %s", async (trigger) => {
    const { session, publication, audio, room } = await fixture();
    await session.startAudioShare();
    if (trigger === "handoff") {
      const next = createSession();
      await next.connect();
      await next.takeOverTab();
    } else if (trigger === "paused") {
      publication.isUpstreamPaused = true;
      await vi.advanceTimersByTimeAsync(2100);
    } else if (trigger === "offline" || trigger === "pagehide")
      browser.window.dispatchEvent(new Event(trigger));
    else if (trigger === "logout") await session.disconnect();
    else if (trigger === "ended") audio.dispatchEvent(new Event(trigger));
    else room.emit(trigger, publication);
    expect(audio.readyState).toBe("ended");
    room.emit("reconnected");
    await flush();
    expect(session.getState().audioShare).toBe("idle");
    expect(captureChannelAudio).toHaveBeenCalledOnce();
  });

  it("retires a late publication, without touching a new share", async () => {
    const { session, publish, publication, remove, audio } = await fixture();
    const next = Object.assign(new FakeMediaTrack({ channelCount: 2 }), {
      label: "Tab audio",
      muted: false,
    });
    const second = { ...publication, track: { mediaStreamTrack: next } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    publish.mockImplementationOnce(async (track) => {
      Object.assign(publication.track, { mediaStreamTrack: track });
      await pending;
      return publication;
    });
    const late = session.startAudioShare();
    await flush();
    expect(session.getState().audioShare).toBe("publishing");
    session.stopAudioShare();
    expect(audio.readyState).toBe("ended");
    vi.mocked(captureChannelAudio).mockResolvedValueOnce({
      audio: next as unknown as MediaStreamTrack,
      source: "tab",
    });
    publish.mockImplementationOnce((track) => {
      Object.assign(second.track, { mediaStreamTrack: track });
      return Promise.resolve(second);
    });
    await session.startAudioShare();
    finish();
    await late;
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      publication.track.mediaStreamTrack,
    );
    expect(next.readyState).toBe("live");
    expect(second.track.mediaStreamTrack.readyState).toBe("live");
    expect(publication.track.mediaStreamTrack.readyState).toBe("ended");
    expect(session.getState().audioShare).toBe("live");
  });

  it.each(["cancel", "logout", "offline"])(
    "never publishes a source selected after %s",
    async (reason) => {
      const { session, publish, audio } = await fixture();
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      vi.mocked(captureChannelAudio).mockImplementationOnce(async (signal) => {
        await pending;
        expect(signal.aborted).toBe(true);
        return { audio: audio as unknown as MediaStreamTrack, source: "tab" };
      });
      const start = session.startAudioShare();
      expect(session.getState()).toMatchObject({
        audioShare: "selecting",
        audioShareSource: null,
      });
      await vi.advanceTimersByTimeAsync(90_100);
      expect(session.getState().audioShare).toBe("selecting");
      if (reason === "cancel") session.cancelPendingShare();
      if (reason === "logout") await session.disconnect();
      if (reason === "offline")
        browser.window.dispatchEvent(new Event("offline"));
      expect(session.getState().audioShare).toBe("idle");
      finish();
      await start;
      expect(audio.readyState).toBe("ended");
      expect(publish).not.toHaveBeenCalled();
    },
  );
});

describe("active speakers and program ducking", () => {
  it("separates remote shared audio from speech, even when the mic is added mid-share", async () => {
    const onSpeakers = vi.fn();
    const session = createSession({ onSpeakers });
    await session.connect();
    const room = FakeRoom.instances[0]!;
    const remote = {
      identity: `v2:${otherId}:${deviceId}:1`,
      audioTrackPublications: new Map(),
    };
    room.remoteParticipants.set(remote.identity, remote);
    const subscribe = (source: string) => {
      const publication = { source, trackSid: source, isMuted: false };
      remote.audioTrackPublications.set(source, publication);
      const track = { kind: "audio", mediaStreamTrack: new FakeMediaTrack() };
      room.emit("trackSubscribed", track, publication, remote);
      return publication;
    };
    const audio = FakeAudioContext.instances[0]!;
    const shared = subscribe("screen_share_audio");
    const level = audio.analysers.at(-1)!;
    level.sample = 0.6;
    room.emit("activeSpeakersChanged", [remote]);
    expect(session.getState().participants[0]).toMatchObject({
      sharingAudio: true,
      speaking: false,
      muted: true,
      level: 0,
    });
    expect(session.getDiagnostics().receivedTrackCount).toBe(0);
    expect(audio.gains.at(-1)?.gain.value).toBe(0.35);
    const microphone = subscribe("microphone");
    await vi.advanceTimersByTimeAsync(100);
    expect(session.getDiagnostics().receivedTrackCount).toBe(1);
    expect(onSpeakers).not.toHaveBeenCalled();
    const micLevel = audio.analysers.at(-1)!;
    micLevel.sample = 0.05;
    await vi.advanceTimersByTimeAsync(100);
    expect(onSpeakers).toHaveBeenLastCalledWith([otherId]);
    micLevel.sample = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
    microphone.isMuted = true;
    room.emit("trackMuted", microphone, remote);
    expect(session.getState().participants[0]?.sharingAudio).toBe(true);
    expect(session.getState().participants[0]?.speaking).toBe(false);
    session.updateSettings({ ...settings, participantVolumes: { friend: 0 } });
    expect(audio.gains.at(-2)?.gain.value).toBe(0.35);
    expect(audio.gains.at(-1)?.gain.value).toBe(0);
    shared.isMuted = true;
    room.emit("trackMuted", shared, remote);
    expect(session.getState().participants[0]?.sharingAudio).toBe(true);
    shared.isMuted = false;
    room.emit("trackUnmuted", shared, remote);
    session.updateSettings({
      ...settings,
      participantVolumes: { friend: 500 },
    });
    expect(audio.gains.at(-2)?.gain.value).toBe(0.35);
    expect(audio.gains.at(-1)?.gain.value).toBe(5);
    micLevel.sample = 0.05;
    microphone.isMuted = false;
    room.emit("trackUnmuted", microphone, remote);
    await vi.advanceTimersByTimeAsync(100);
    expect(onSpeakers).toHaveBeenLastCalledWith([otherId]);
    room.emit("activeSpeakersChanged", []);
    await vi.advanceTimersByTimeAsync(100);
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
  });
  async function speakingRoom() {
    const onSpeakers = vi.fn();
    const session = createSession({ onSpeakers });
    await session.connect();
    const room = FakeRoom.instances[0]!;
    const publication = {
      trackSid: "voice-a",
      isMuted: false,
      source: "microphone",
    };
    const remote = {
      identity: `v2:${otherId}:${deviceId}:1`,
      audioTrackPublications: new Map([[publication.trackSid, publication]]),
    };
    const track = { kind: "audio", mediaStreamTrack: new FakeMediaTrack() };
    room.remoteParticipants.set(remote.identity, remote);
    room.emit("trackSubscribed", track, publication, remote);
    room.emit("activeSpeakersChanged", [remote]);
    expect(onSpeakers).toHaveBeenLastCalledWith([otherId]);
    return { session, room, onSpeakers, remote, track, publication };
  }

  it.each([
    "reconnecting",
    "signalReconnecting",
    "disconnected",
    "participantDisconnected",
    "trackMuted",
    "trackUnsubscribed",
    "roster",
  ])(
    "clears speech immediately on %s, ignoring stale reports",
    async (event) => {
      const { room, session, onSpeakers, remote, track, publication } =
        await speakingRoom();
      if (event === "roster") session.updateMembers([]);
      else if (event === "trackMuted") {
        publication.isMuted = true;
        room.emit(event, publication, remote);
      } else if (event === "trackUnsubscribed") {
        room.emit(event, track, publication, remote);
      } else room.emit(event, remote);
      expect(onSpeakers).toHaveBeenLastCalledWith([]);
      room.emit("activeSpeakersChanged", [remote]);
      expect(onSpeakers).toHaveBeenLastCalledWith([]);
      expect(session.getState().participants.some((p) => p.speaking)).toBe(
        false,
      );
    },
  );

  it("releases an ended track on the existing meter tick without a final report", async () => {
    const { track, onSpeakers } = await speakingRoom();
    await vi.advanceTimersByTimeAsync(300);
    expect(onSpeakers).toHaveBeenCalledOnce();
    track.mediaStreamTrack.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
  });

  it("waits for fresh speech after reconnect and tracks normal silence again", async () => {
    const { room, remote, onSpeakers } = await speakingRoom();
    room.emit("reconnecting");
    room.emit("reconnected");
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
    room.emit("activeSpeakersChanged", [remote]);
    expect(onSpeakers).toHaveBeenLastCalledWith([otherId]);
    room.emit("activeSpeakersChanged", []);
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
  });

  it("keeps the other active speaker and releases local speech on PTT up", async () => {
    const { room, session, remote, onSpeakers } = await speakingRoom();
    await session.openMicrophone(true);
    session.setPushToTalkPressed(true);
    await flush();
    const local = { identity: memberId };
    room.emit("activeSpeakersChanged", [remote, local]);
    expect(onSpeakers).toHaveBeenLastCalledWith([otherId, memberId]);
    room.emit("participantDisconnected", remote);
    expect(onSpeakers).toHaveBeenLastCalledWith([memberId]);
    session.setPushToTalkPressed(false);
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
    room.emit("activeSpeakersChanged", [local]);
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
  });

  it("ignores old track teardown after a replacement with the same SID", async () => {
    const { room, session, onSpeakers, remote, track, publication } =
      await speakingRoom();
    const replacement = { ...track, mediaStreamTrack: new FakeMediaTrack() };
    room.emit("trackSubscribed", replacement, publication, remote);
    room.emit("trackUnsubscribed", track, publication, remote);
    expect(session.getDiagnostics().receivedTrackCount).toBe(1);
    expect(onSpeakers).toHaveBeenLastCalledWith([otherId]);
    room.emit("trackUnsubscribed", replacement, publication, remote);
    expect(onSpeakers).toHaveBeenLastCalledWith([]);
  });
});

describe("room participant audio mapping and tab ownership", () => {
  it("keeps unrecognised audio muted, applies stable account preferences when admitted, removes graphs on unsubscribe", async () => {
    const session = createSession({
      members: [],
      settings: { ...settings, participantVolumes: { friend: 350 } },
    });
    await session.connect();
    const room = FakeRoom.instances[0]!;
    const track = {
      kind: "audio",
      mediaStreamTrack: new FakeMediaTrack(),
      getRTCStatsReport: () => Promise.resolve(undefined),
    };
    room.emit(
      "trackSubscribed",
      track,
      { trackSid: "remote-track", source: "microphone" },
      { identity: `v2:${otherId}:${deviceId}:1` },
    );
    expect(FakeAudioContext.instances[0]?.gains[2]?.gain.value).toBe(0);
    session.updateMembers([
      { id: otherId, accountId: "friend", nickname: "Friend" },
    ]);
    expect(FakeAudioContext.instances[0]?.gains[2]?.gain.value).toBe(3.5);
    room.emit("trackUnsubscribed", track, { trackSid: "remote-track" });
    expect(session.getDiagnostics().receivedTrackCount).toBe(0);
    expect(
      FakeAudioContext.instances[0]?.sources[0]?.disconnect,
    ).toHaveBeenCalledOnce();
  });

  it("does not let an automatic second tab kick the owner, but supports explicit safe handoff", async () => {
    const first = createSession();
    const second = createSession();
    await first.connect();
    await first.openMicrophone();
    await second.connect();
    expect(first.getState().connection).toBe("connected");
    expect(second.getState().connection).toBe("other-tab");
    expect(FakeRoom.instances).toHaveLength(1);
    await second.takeOverTab();
    expect(first.getState()).toMatchObject({
      connection: "other-tab",
      microphone: "off",
    });
    expect(second.getState()).toMatchObject({
      connection: "connected",
      microphone: "off",
    });
    expect(FakeLocalAudioTrack.instances[0]?.raw.readyState).toBe("ended");
    expect(FakeRoom.instances).toHaveLength(2);
    expect(browser.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
  });

  it("does not pretend BroadcastChannel alone provides a lock", async () => {
    vi.stubGlobal("navigator", { mediaDevices: browser.mediaDevices });
    const session = createSession();
    await session.connect();
    expect(session.getState().connection).toBe("unsupported");
    expect(FakeRoom.instances).toHaveLength(0);
  });

  it("exposes only aggregate safe diagnostics", async () => {
    const session = createSession();
    await session.connect();
    await session.openMicrophone();
    const diagnostics = JSON.stringify(session.getDiagnostics());
    for (const secret of [
      "private-token",
      "voice.invalid",
      "mic-one",
      memberId,
      deviceId,
      "friend",
    ])
      expect(diagnostics).not.toContain(secret);
  });
});
