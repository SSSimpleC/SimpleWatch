import { afterEach, describe, expect, it, vi } from "vitest";
import {
  preferSystemEchoCancellation,
  readInputProcessing,
} from "../src/voice/input-processing.js";
import {
  captureChannels,
  captureConstraints,
  concreteInputDeviceId,
  memberForIdentity,
  normalizeVoiceSettings,
  voicePublishOptions,
  volumeGain,
} from "../src/voice/policy.js";

describe("voice policy", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("limits shared tab playback independently of speaker boosts", () => {
    const member = "00000000-0000-4000-8000-000000000001";
    const settings = {
      mode: "dialogue",
      participantVolumes: { [member]: 350 },
      masterVolume: 70,
      microphoneGain: 100,
      inputDeviceId: "",
    } as const;
    expect(
      normalizeVoiceSettings({ ...settings, sharedVolumes: { guest: 30 } }),
    ).not.toHaveProperty("sharedVolumes");
    const result = normalizeVoiceSettings({
      ...settings,
      sharedVolumes: { [member]: 200, guest: 70 },
    });
    expect(result.sharedVolumes).toEqual({ [member]: 200 });
    expect(result.participantVolumes).toEqual({ [member]: 350 });
  });

  it("requests isolation only for supported system capture, retaining the selected device on retry", () => {
    const settings = {
      mode: "system",
      inputDeviceId: "usb",
      noiseLevel: 4,
    } as const;
    const standard = {
      deviceId: { exact: "usb" },
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    vi.stubGlobal("navigator", { mediaDevices: {} });
    expect(captureConstraints(settings)).not.toHaveProperty("voiceIsolation");
    vi.stubGlobal("navigator", {
      mediaDevices: {
        getSupportedConstraints: () => ({ voiceIsolation: true }),
      },
    });
    expect(captureConstraints(settings)).toEqual({
      ...standard,
      channelCount: { ideal: 1 },
      voiceIsolation: { ideal: true },
    });
    expect(captureConstraints(settings, true)).toEqual(standard);
    expect(
      captureConstraints({ ...settings, mode: "dialogue" }),
    ).not.toHaveProperty("voiceIsolation");
    expect(
      captureConstraints({ ...settings, mode: "original" }),
    ).not.toHaveProperty("voiceIsolation");
    expect(
      normalizeVoiceSettings({
        ...settings,
        microphoneGain: 100,
        masterVolume: 50,
        participantVolumes: {},
      }),
    ).toMatchObject({
      mode: "system",
      noiseLevel: 1,
    });
    expect(voicePublishOptions("system")).toEqual(
      voicePublishOptions("dialogue"),
    );
  });

  it("never infers enabled DSP from a request, a capability, or truthy vendor values", async () => {
    const applyConstraints = vi.fn();
    const raw = {
      readyState: "live",
      getSettings: () => ({
        echoCancellation: "custom",
        voiceIsolation: "true",
        noiseSuppression: false,
      }),
      getCapabilities: () => ({
        echoCancellation: [true, false],
        voiceIsolation: [true],
      }),
      applyConstraints,
    } as unknown as MediaStreamTrack;
    await preferSystemEchoCancellation(raw, { echoCancellation: true });
    expect(applyConstraints).not.toHaveBeenCalled();
    expect(readInputProcessing(raw)).toEqual({
      echoCancellation: null,
      voiceIsolation: null,
      noiseSuppression: false,
      autoGainControl: null,
    });
  });

  it("keeps the exact microphone and original AEC request if a named mode is rejected", async () => {
    const applyConstraints = vi
      .fn()
      .mockRejectedValue(new Error("unsupported combination"));
    const raw = {
      readyState: "live",
      getSettings: () => ({ echoCancellation: true, voiceIsolation: false }),
      getCapabilities: () => ({ echoCancellation: [true, "all"] }),
      applyConstraints,
    } as unknown as MediaStreamTrack;
    const constraints = captureConstraints({
      mode: "system",
      inputDeviceId: "mic",
    });
    await preferSystemEchoCancellation(raw, constraints);
    expect(applyConstraints).toHaveBeenCalledExactlyOnceWith({
      ...constraints,
      echoCancellation: { exact: "all" },
      deviceId: { exact: "mic" },
    });
    expect(constraints.echoCancellation).toBe(true);
    expect(readInputProcessing(raw)).toMatchObject({
      echoCancellation: true,
      voiceIsolation: false,
    });
  });

  it("clamps finite gains and prevents NaN or negative output", () => {
    expect(volumeGain(500, 500)).toBe(5);
    expect(volumeGain(200, 200)).toBe(2);
    expect(volumeGain(-4, 500)).toBe(0);
    expect(volumeGain(Infinity, 500)).toBe(1);
    expect(
      normalizeVoiceSettings({
        masterVolume: NaN,
        participantVolumes: { one: 900 },
        microphoneGain: -10,
        inputDeviceId: "",
        mode: "dialogue",
      }),
    ).toMatchObject({
      masterVolume: 50,
      participantVolumes: { one: 500 },
      microphoneGain: 0,
    });
  });

  it("explicitly controls capture DSP without adding experimental voiceIsolation", () => {
    const dialogue = captureConstraints({
      mode: "dialogue",
      inputDeviceId: "mic",
    });
    expect(dialogue).toEqual({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      deviceId: { exact: "mic" },
      channelCount: { ideal: 1 },
    });
    expect(dialogue).not.toHaveProperty("voiceIsolation");
    expect(
      captureConstraints({ mode: "original", inputDeviceId: "" }, true),
    ).toEqual({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });
  });

  it("requests mono without setting the original microphone sample rate or enabling DSP", () => {
    const original = captureConstraints({
      mode: "original",
      inputDeviceId: "",
    });
    expect(original).toEqual({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 1 },
    });
  });

  it("reports the physical input independently from the mono publication", () => {
    expect(captureChannels({})).toEqual({ channels: 1, confirmed: false });
    expect(captureChannels({ channelCount: 1 })).toEqual({
      channels: 1,
      confirmed: true,
    });
    expect(captureChannels({ channelCount: 2 })).toEqual({
      channels: 2,
      confirmed: true,
    });
    expect(voicePublishOptions("dialogue", 128).audioPreset?.maxBitrate).toBe(
      128_000,
    );
    expect(voicePublishOptions("dialogue")).toEqual({
      audioPreset: { maxBitrate: 96_000, priority: "high" },
      forceStereo: false,
      dtx: true,
      red: true,
    });
    expect(voicePublishOptions("original")).toEqual({
      audioPreset: { maxBitrate: 96_000, priority: "high" },
      forceStereo: false,
      dtx: false,
      red: false,
    });
  });

  it("resolves default routes only to a unique physical microphone group", () => {
    const devices = [
      { kind: "audioinput" as const, deviceId: "default", groupId: "group-a" },
      { kind: "audioinput" as const, deviceId: "usb-mic", groupId: "group-a" },
      { kind: "audiooutput" as const, deviceId: "speaker", groupId: "group-a" },
    ];
    expect(concreteInputDeviceId({ deviceId: "known" })).toBe("known");
    expect(concreteInputDeviceId({ deviceId: "system-default" })).toBe("");
    expect(concreteInputDeviceId({ deviceId: "__proto__" })).toBe("");
    expect(concreteInputDeviceId({ deviceId: "default" }, devices)).toBe("");
    expect(
      concreteInputDeviceId(
        { deviceId: "default", groupId: "group-a" },
        devices,
      ),
    ).toBe("usb-mic");
    expect(
      concreteInputDeviceId(
        { deviceId: "communications", groupId: "group-a" },
        devices,
      ),
    ).toBe("usb-mic");
    expect(
      concreteInputDeviceId({ groupId: "group-a" }, [
        ...devices,
        { kind: "audioinput", deviceId: "other-mic", groupId: "group-a" },
      ]),
    ).toBe("");
    expect(concreteInputDeviceId({ groupId: "missing" }, devices)).toBe("");
  });

  it("maps only an admitted member, never trusts participant metadata or a display name", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const device = "00000000-0000-4000-8000-000000000002";
    const member = { id, accountId: "account-one", nickname: "Friend" };
    expect(memberForIdentity(`v2:${id}:${device}:100`, [member])).toBe(member);
    expect(memberForIdentity(id, [member])).toBe(member);
    expect(
      memberForIdentity(`v2:${id}:${device}:NaN`, [member]),
    ).toBeUndefined();
    expect(memberForIdentity("Friend", [member])).toBeUndefined();
    expect(memberForIdentity(`v2:${id}:${device}:100`, [])).toBeUndefined();
  });
});
