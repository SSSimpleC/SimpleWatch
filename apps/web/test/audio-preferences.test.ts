import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyProgramOutput,
  audioPreferencesKey,
  clearAudioPreferences,
  createDefaultAudioPreferences,
  getMicrophoneGain,
  loadPreferences,
  programOutputVolume,
  purgeNonAudioStorage,
  recheckMicrophoneOnEntry,
  savePreferences,
  setMicrophoneOnEntry,
  subscribeAudioPreferences,
  subscribeAudioPreferenceResets,
  toggleParticipantVolume,
  voiceMixSettings,
  withMicrophoneGain,
  withParticipantVolume,
  withSharedVolume,
  type AudioPreferences,
} from "../src/preferences.js";

const owner = "019f0000-0000-7000-8000-000000000001";
const otherOwner = "019f0000-0000-7000-8000-000000000002";
const member = "019f0000-0000-7000-8000-000000000003";

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
  vi.stubGlobal("sessionStorage", new MemoryStorage());
  vi.stubGlobal("window", new EventTarget());
  clearAudioPreferences();
});
afterEach(() => {
  clearAudioPreferences();
  vi.unstubAllGlobals();
});

function stored(preferences: AudioPreferences): string {
  return JSON.stringify({ version: 3, preferences });
}

describe("local program ducking", () => {
  it.each([
    [0, 0.8],
    [25, 0.6],
    [50, 0.4],
    [100, 0],
  ])("reduces by %i%% during speech", (duckPercent, expected) => {
    const prefs = { programVolume: 80, autoDuck: true, duckPercent };
    expect(programOutputVolume(prefs, true)).toBeCloseTo(expected);
    expect(programOutputVolume(prefs, false)).toBe(0.8);
    expect(programOutputVolume({ ...prefs, autoDuck: false }, true)).toBe(0.8);
  });

  it("updates a playing program without touching sync, microphone or voice gains", () => {
    const prefs = {
      ...withParticipantVolume(loadPreferences(owner), member, 220),
      autoDuck: true,
      programVolume: 80,
      callVolume: 35,
      microphoneGains: { mic: 123 },
    };
    const video = {
      volume: 0.8,
      muted: false,
      currentTime: 14.5,
      playbackRate: 1.25,
      paused: false,
      play: vi.fn(),
      pause: vi.fn(),
    };
    const update = (speaking: boolean, priming = false) => {
      const level = programOutputVolume(prefs, speaking);
      applyProgramOutput(video, { level, priming });
    };
    update(true);
    expect(video.volume).toBeCloseTo(0.4);
    prefs.duckPercent = 100;
    update(true);
    expect(video).toMatchObject({ muted: true, volume: 0 });
    prefs.duckPercent = 75;
    update(true);
    expect(video).toMatchObject({ muted: false, volume: 0.2 });
    prefs.programVolume = 40;
    update(true);
    expect(video.volume).toBeCloseTo(0.1);
    prefs.autoDuck = false;
    update(true);
    expect(video.volume).toBeCloseTo(0.4);
    prefs.autoDuck = true;
    update(true, true);
    expect(video).toMatchObject({ muted: true, volume: 0.1 });
    update(true);
    expect(video).toMatchObject({ muted: false, volume: 0.1 });
    update(false);
    expect(video).toMatchObject({ muted: false, volume: 0.4 });
    expect(prefs).toMatchObject({
      programVolume: 40,
      callVolume: 35,
      participantVolumes: { [member]: 220 },
      microphoneGains: { mic: 123 },
    });
    expect(video).toMatchObject({
      currentTime: 14.5,
      playbackRate: 1.25,
      paused: false,
    });
    expect(video.play).not.toHaveBeenCalled();
    expect(video.pause).not.toHaveBeenCalled();
  });

  it("keeps a manual program mute through speech, unlock and disabling ducking", () => {
    const video = { volume: 1, muted: false };
    const prefs = { programVolume: 0, autoDuck: true, duckPercent: 50 };
    for (const speaking of [true, false]) {
      for (const priming of [true, false]) {
        const level = programOutputVolume(prefs, speaking);
        applyProgramOutput(video, { level, priming });
        expect(video).toEqual({ muted: true, volume: 0 });
      }
      prefs.autoDuck = false;
    }
  });

  it("does not reschedule voice gains when only program controls change", () => {
    const initial = withMicrophoneGain(
      withParticipantVolume(loadPreferences(owner), member, 215),
      145,
      "mic-a",
    );
    const guests = { "member:guest": 70 };
    const before = voiceMixSettings(initial, guests, "mic-a");
    savePreferences(
      { ...initial, programVolume: 0, autoDuck: true, duckPercent: 100 },
      owner,
    );
    const current = loadPreferences(owner);
    expect(current.participantVolumes).not.toBe(initial.participantVolumes);
    const after = voiceMixSettings(current, guests, "mic-a");
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(after).toEqual({
      shareGain: 100,
      masterVolume: 50,
      participantVolumes: { [member]: 215, ...guests },
      microphoneGain: 145,
      inputDeviceId: "",
      mode: "dialogue",
      noiseLevel: 2,
    });
    const muted = toggleParticipantVolume(current, member);
    const changed = voiceMixSettings(
      { ...muted, callVolume: 0, inputDeviceId: "mic-b", mode: "original" },
      { "member:guest": 0 },
      "mic-b",
    );
    expect(changed).toEqual({
      shareGain: 100,
      masterVolume: 0,
      participantVolumes: { [member]: 0, "member:guest": 0 },
      microphoneGain: 100,
      inputDeviceId: "mic-b",
      mode: "original",
      noiseLevel: 0,
    });
  });
});

describe("microphone entry intent", () => {
  const key = audioPreferencesKey(owner)!;

  it("only accepts explicit intent and ignores stale mixer snapshots in either direction", () => {
    const off = loadPreferences(owner);
    savePreferences({ ...off, microphoneOnEntry: true }, owner);
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    setMicrophoneOnEntry(owner, true);
    savePreferences({ ...off, programVolume: 23 }, owner);
    const on = loadPreferences(owner);
    expect(on.microphoneOnEntry).toBe(true);
    expect(recheckMicrophoneOnEntry(owner)).toBe(true);
    expect(recheckMicrophoneOnEntry(otherOwner)).toBe(false);
    setMicrophoneOnEntry(owner, false);
    savePreferences({ ...on, callVolume: 20 }, owner);
    expect(loadPreferences(owner)).toMatchObject({
      microphoneOnEntry: false,
      callVolume: 20,
      programVolume: 23,
    });
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
  });

  it("revokes both always-on and armed intent on either PTT change", () => {
    for (const pushToTalk of [true, false]) {
      setMicrophoneOnEntry(owner, true);
      expect(recheckMicrophoneOnEntry(owner)).toBe(true);
      savePreferences({ ...loadPreferences(owner), pushToTalk }, owner);
      expect(loadPreferences(owner).microphoneOnEntry).toBe(false);
      expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    }
  });

  it("invalidates the cache while the lobby has no audio subscribers", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeAudioPreferences(listener);
    setMicrophoneOnEntry(owner, true);
    unsubscribe();
    listener.mockClear();
    localStorage.removeItem(key);
    window.dispatchEvent(
      Object.assign(new Event("storage"), { key, newValue: null }),
    );
    expect(listener).not.toHaveBeenCalled();
    expect(loadPreferences(owner).microphoneOnEntry).toBe(false);
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
  });

  it("rechecks across tabs even before a queued storage event arrives", () => {
    setMicrophoneOnEntry(owner, true);
    const on = loadPreferences(owner);
    for (const change of [
      { pushToTalk: true },
      { mode: "original" as const },
      { noiseLevel: 4 as const },
      { inputDeviceId: "new-mic" },
      { microphoneOnEntry: false },
    ]) {
      localStorage.setItem(key, stored({ ...on, ...change }));
      expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    }
    savePreferences({ ...on, callVolume: 25 }, owner);
    expect(loadPreferences(owner).microphoneOnEntry).toBe(false);
    localStorage.setItem(key, stored({ ...on, callVolume: 30 }));
    savePreferences({ ...loadPreferences(owner), programVolume: 17 }, owner);
    expect(recheckMicrophoneOnEntry(owner)).toBe(true);
    localStorage.removeItem(key);
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    localStorage.setItem(key, "{");
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
  });

  it("edits only the selected level when other tabs mute sources before storage events", () => {
    savePreferences(
      withMicrophoneGain(loadPreferences(owner), 170, "usb-mic"),
      owner,
    );
    const prior = loadPreferences(owner);
    const muted = withParticipantVolume(
      withMicrophoneGain(prior, 0, "usb-mic"),
      member,
      0,
    );
    localStorage.setItem(
      key,
      stored({
        ...muted,
        callVolume: 0,
        previousCallVolume: 72,
        programVolume: 0,
      }),
    );
    savePreferences((latest) => ({ ...latest, noiseLevel: 4 }), owner);
    savePreferences(
      (latest) => withMicrophoneGain(latest, 120, "studio"),
      owner,
    );
    expect(loadPreferences(owner)).toMatchObject({
      noiseLevel: 4,
      callVolume: 0,
      previousCallVolume: 72,
      programVolume: 0,
      participantVolumes: { [member]: 0 },
      microphoneGains: { "usb-mic": 0, studio: 120 },
    });
  });

  it("does not restore an old opt-in after a failed mute or reset", () => {
    setMicrophoneOnEntry(owner, true);
    const deny = () => {
      throw new Error("denied");
    };
    const write = vi.spyOn(localStorage, "setItem").mockImplementation(deny);
    const remove = vi
      .spyOn(localStorage, "removeItem")
      .mockImplementation(deny);
    setMicrophoneOnEntry(owner, false);
    expect(loadPreferences(owner).microphoneOnEntry).toBe(false);
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    clearAudioPreferences();
    write.mockRestore();
    remove.mockRestore();
    expect(loadPreferences(owner).microphoneOnEntry).toBe(false);
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    savePreferences({ ...loadPreferences(owner), programVolume: 10 }, owner);
    expect(loadPreferences(owner).microphoneOnEntry).toBe(false);
  });

  it("never treats rejected storage reads as permission to restore", () => {
    setMicrophoneOnEntry(owner, true);
    const read = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    read.mockRestore();
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    purgeNonAudioStorage();
    expect(localStorage.getItem(key)).toContain('"microphoneOnEntry":false');
  });

  it("keeps valid mixer preferences when updating only the mic intent", () => {
    const mixer = {
      ...loadPreferences(owner),
      outputDeviceId: "headphones",
      inputDeviceId: "usb-mic",
      previousCallVolume: 78,
      callVolume: 0,
      microphoneGains: { "usb-mic": 0 },
    };
    localStorage.setItem(key, stored(mixer));
    setMicrophoneOnEntry(owner, true);
    expect(loadPreferences(owner)).toEqual({
      ...mixer,
      microphoneOnEntry: true,
    });
    expect(recheckMicrophoneOnEntry(owner)).toBe(true);
    setMicrophoneOnEntry(owner, false);
    expect(loadPreferences(owner)).toEqual(mixer);
  });
});

describe("account-scoped audio preferences", () => {
  it("reads prior records without a tab mix and remembers only account-scoped shares", () => {
    const key = audioPreferencesKey(owner)!;
    const prior = withParticipantVolume(
      createDefaultAudioPreferences(),
      member,
      340,
    );
    delete prior.sharedVolumes;
    delete prior.shareGain;
    localStorage.setItem(key, stored(prior));
    const prefs = loadPreferences(owner);
    expect(prefs.sharedVolumes).toEqual({});
    expect(prefs.shareGain).toBe(100);
    expect(voiceMixSettings(prefs, {}, "")).not.toHaveProperty("sharedVolumes");
    expect(withSharedVolume(prefs, "guest", 50)).toBe(prefs);
    expect(withSharedVolume(prefs, member, NaN)).toBe(prefs);
    savePreferences(
      withSharedVolume(withSharedVolume(prefs, member, -1), otherOwner, 460),
      owner,
    );
    window.dispatchEvent(
      Object.assign(new Event("storage"), {
        key,
        newValue: localStorage.getItem(key),
      }),
    );
    const saved = loadPreferences(owner);
    expect(voiceMixSettings(saved, {}, "")).toMatchObject({
      participantVolumes: { [member]: 340 },
      sharedVolumes: { [member]: 0, [otherOwner]: 200 },
    });
    expect(loadPreferences(otherOwner).sharedVolumes).toEqual({});
    for (const [gain, clamped] of [
      [220, 200],
      [0, 0],
      [70, 70],
      [-100, 0],
    ] as const) {
      savePreferences((current) => ({ ...current, shareGain: gain }), owner);
      const newValue = localStorage.getItem(key);
      expect(newValue).not.toContain('"shareGain":');
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key, newValue }),
      );
      expect(voiceMixSettings(loadPreferences(owner), {}, "")).toMatchObject({
        shareGain: clamped,
        sharedVolumes: { [member]: 0, [otherOwner]: 200 },
      });
    }
    expect(loadPreferences(otherOwner).shareGain).toBe(100);
    const current = loadPreferences(owner);
    savePreferences({ ...current, sharedVolumes: { guest: 51 } }, owner);
    expect(loadPreferences(owner)).toBe(current);
    expect(localStorage.getItem(key)).not.toContain("guest");
  });

  it("persists system mode without granting entry capture or losing the dialogue level", () => {
    savePreferences(
      { ...createDefaultAudioPreferences(), mode: "system", noiseLevel: 4 },
      owner,
    );
    window.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: audioPreferencesKey(owner),
        newValue: "refresh",
      }),
    );
    const saved = loadPreferences(owner);
    expect(saved).toMatchObject({
      mode: "system",
      noiseLevel: 4,
      microphoneOnEntry: false,
    });
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    expect(voiceMixSettings(saved, {}, "")).toMatchObject({
      mode: "system",
      noiseLevel: 1,
    });
    expect(
      voiceMixSettings({ ...saved, mode: "dialogue" }, {}, ""),
    ).toMatchObject({ noiseLevel: 4 });
    expect(loadPreferences(otherOwner).mode).toBe("dialogue");
  });

  it("does not expand a prior screening opt-in into background capture at sign-in", () => {
    const key = audioPreferencesKey(owner)!;
    const previous = {
      ...createDefaultAudioPreferences(),
      microphoneOnEntry: true,
      callVolume: 34,
      inputDeviceId: "portable",
      microphoneGains: { portable: 148 },
    };
    localStorage.setItem(
      key,
      JSON.stringify({ version: 2, preferences: previous }),
    );
    expect(loadPreferences(owner)).toEqual({
      ...previous,
      microphoneOnEntry: false,
    });
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    savePreferences((current) => ({ ...current, callVolume: 65 }), owner);
    expect(recheckMicrophoneOnEntry(owner)).toBe(false);
    setMicrophoneOnEntry(owner, true);
    expect(recheckMicrophoneOnEntry(owner)).toBe(true);
  });
  it("starts at 50% master and 100% input gain without a persisted open-mic flag", () => {
    const preferences = loadPreferences(owner);
    expect(preferences.callVolume).toBe(50);
    expect(preferences.programVolume).toBe(100);
    expect(preferences.autoDuck).toBe(false);
    expect(preferences.duckPercent).toBe(50);
    expect(preferences.mode).toBe("dialogue");
    expect(getMicrophoneGain(preferences)).toBe(100);
    expect(
      Object.keys(preferences).some((key) =>
        /enabled|armed|token|session/i.test(key),
      ),
    ).toBe(false);
  });

  it("migrates an older v2 switch without resetting local mix or device gains", () => {
    const previous = {
      ...withParticipantVolume(loadPreferences(otherOwner), member, 260),
      inputDeviceId: "mic",
      microphoneGains: { mic: 156 },
      autoDuck: true,
      programVolume: 72,
      callVolume: 0,
    };
    const key = audioPreferencesKey(owner)!;
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 2,
        preferences: { ...previous, duckPercent: undefined },
      }),
    );
    const migrated = loadPreferences(owner);
    expect(migrated).toEqual({ ...previous, duckPercent: 50 });
    expect(programOutputVolume(migrated, true)).toBeCloseTo(0.36);
    purgeNonAudioStorage();
    const record = localStorage.getItem(key);
    expect(record).not.toContain('"shareGain":');
    window.dispatchEvent(
      Object.assign(new Event("storage"), { key, newValue: record }),
    );
    expect(loadPreferences(owner)).toEqual(migrated);
  });

  it.each([0, 64, 100])("persists %i%% per account", (duckPercent) => {
    const key = audioPreferencesKey(owner)!;
    savePreferences(
      { ...loadPreferences(owner), autoDuck: true, duckPercent },
      owner,
    );
    savePreferences({ ...loadPreferences(owner), autoDuck: false }, owner);
    purgeNonAudioStorage();
    const unsubscribe = subscribeAudioPreferences(() => undefined);
    try {
      // Evict the cached record and read the actual persisted envelope.
      window.dispatchEvent(
        Object.assign(new Event("storage"), {
          key,
          newValue: localStorage.getItem(key),
        }),
      );
      const reloaded = loadPreferences(owner);
      expect(reloaded).toMatchObject({ autoDuck: false, duckPercent });
      expect(loadPreferences(otherOwner).duckPercent).toBe(50);
      savePreferences({ ...reloaded, autoDuck: true }, owner);
      expect(programOutputVolume(loadPreferences(owner), true)).toBeCloseTo(
        (100 - duckPercent) / 100,
      );
      clearAudioPreferences();
      expect(loadPreferences(owner)).toMatchObject({
        autoDuck: false,
        duckPercent: 50,
      });
    } finally {
      unsubscribe();
    }
  });

  it("does not inspect storage before authentication or adopt legacy shared data", () => {
    localStorage.setItem(
      "simplewatch.audio-preferences.v1",
      JSON.stringify({ callVolume: 99 }),
    );
    const spy = vi.spyOn(localStorage, "getItem");
    expect(loadPreferences(null).callVolume).toBe(50);
    savePreferences(
      { ...createDefaultAudioPreferences(), callVolume: 99 },
      null,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(loadPreferences(owner).callVolume).toBe(50);
    expect(localStorage.getItem("simplewatch.audio-preferences.v1")).toBeNull();
  });

  it("remembers stable account volume across rooms without leaking between owners", () => {
    const preferences = withParticipantVolume(
      { ...loadPreferences(owner), callVolume: 35 },
      member,
      420,
    );
    savePreferences(preferences, owner);
    expect(loadPreferences(owner).participantVolumes[member]).toBe(420);
    expect(loadPreferences(owner).callVolume).toBe(35);
    expect(loadPreferences(otherOwner).callVolume).toBe(50);
    expect(loadPreferences(otherOwner).participantVolumes).toEqual({});
    expect(audioPreferencesKey(owner)).not.toBe(
      audioPreferencesKey(otherOwner),
    );
  });

  it("remembers input gain per real device and starts a new device at unity", () => {
    let preferences = withMicrophoneGain(
      loadPreferences(owner),
      180,
      "microphone-a",
    );
    preferences = withMicrophoneGain(preferences, 70, "microphone-b");
    savePreferences(preferences, owner);
    expect(getMicrophoneGain(loadPreferences(owner), "microphone-a")).toBe(180);
    expect(getMicrophoneGain(loadPreferences(owner), "microphone-b")).toBe(70);
    expect(getMicrophoneGain(loadPreferences(owner), "microphone-c")).toBe(100);
  });

  it("never inherits default aliases when a different physical device appears", () => {
    let preferences: AudioPreferences = {
      ...loadPreferences(owner),
      microphoneGains: {
        "system-default": 180,
        default: 170,
        communications: 160,
      },
    };
    for (const alias of ["", "default", "communications", "system-default"]) {
      expect(getMicrophoneGain(preferences, alias)).toBe(100);
      expect(withMicrophoneGain(preferences, 200, alias)).toBe(preferences);
    }
    expect(getMicrophoneGain(preferences, "resolved-default-microphone")).toBe(
      100,
    );
    preferences = withMicrophoneGain(
      preferences,
      75,
      "resolved-default-microphone",
    );
    expect(getMicrophoneGain(preferences, "resolved-default-microphone")).toBe(
      75,
    );
    expect(
      getMicrophoneGain({
        ...preferences,
        inputDeviceId: "new-explicit-microphone",
      }),
    ).toBe(100);
    savePreferences(preferences, owner);
    expect(
      getMicrophoneGain(loadPreferences(owner), "another-default-microphone"),
    ).toBe(100);
    expect(
      getMicrophoneGain(
        loadPreferences(otherOwner),
        "resolved-default-microphone",
      ),
    ).toBe(100);
  });

  it("restores a person's previous nonzero gain when unmuting", () => {
    let preferences = withParticipantVolume(
      loadPreferences(owner),
      member,
      260,
    );
    preferences = toggleParticipantVolume(preferences, member);
    expect(preferences.participantVolumes[member]).toBe(0);
    savePreferences(preferences, owner);
    expect(
      toggleParticipantVolume(loadPreferences(owner), member)
        .participantVolumes[member],
    ).toBe(260);
  });

  it("clamps finite values, rejects unknown credential fields and prototype keys", () => {
    const values = {
      ...createDefaultAudioPreferences(),
      callVolume: 999,
      programVolume: -1,
      duckPercent: 135,
      participantVolumes: { [member]: 900 },
      microphoneGains: { device: -100 },
    };
    localStorage.setItem(audioPreferencesKey(owner)!, stored(values));
    const preferences = loadPreferences(owner);
    expect(preferences.callVolume).toBe(100);
    expect(preferences.programVolume).toBe(0);
    expect(preferences.duckPercent).toBe(100);
    expect(preferences.participantVolumes[member]).toBe(500);
    expect(preferences.microphoneGains.device).toBe(0);
    savePreferences(
      { ...preferences, token: "must-not-persist" } as AudioPreferences,
      owner,
    );
    expect(localStorage.getItem(audioPreferencesKey(owner)!)).not.toContain(
      "must-not-persist",
    );
    expect(withMicrophoneGain(preferences, 180, "__proto__")).toBe(preferences);
    expect(withParticipantVolume(preferences, "not-an-account", 300)).toBe(
      preferences,
    );
  });

  it.each([
    "{",
    "x".repeat(32_769),
    JSON.stringify({ version: 2, preferences: { callVolume: 80 } }),
  ])("rejects invalid or oversized persisted data", (input) => {
    localStorage.setItem(audioPreferencesKey(owner)!, input);
    expect(loadPreferences(owner)).toEqual(createDefaultAudioPreferences());
  });

  it("rejects excessive records and invalid scalar types", () => {
    const preferences = createDefaultAudioPreferences();
    preferences.microphoneGains = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`device-${index}`, 100]),
    );
    localStorage.setItem(audioPreferencesKey(owner)!, stored(preferences));
    expect(loadPreferences(owner).microphoneGains).toEqual({});
    savePreferences(
      { ...createDefaultAudioPreferences(), callVolume: Number.NaN },
      owner,
    );
    expect(loadPreferences(owner).callVolume).toBe(50);
    savePreferences({ ...loadPreferences(owner), duckPercent: -5 }, owner);
    expect(loadPreferences(owner).duckPercent).toBe(0);
    savePreferences(
      { ...loadPreferences(owner), duckPercent: Number.NaN },
      owner,
    );
    expect(loadPreferences(owner).duckPercent).toBe(0);
  });

  it("keeps validated settings in memory when browser storage fails", () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    savePreferences({ ...loadPreferences(owner), callVolume: 27 }, owner);
    expect(loadPreferences(owner).callVolume).toBe(27);
    expect(loadPreferences(otherOwner).callVolume).toBe(50);
  });

  it("updates other subscribers only with validated account data", () => {
    expect(loadPreferences(owner).callVolume).toBe(50);
    const listener = vi.fn();
    const unsubscribe = subscribeAudioPreferences(listener);
    localStorage.setItem(
      audioPreferencesKey(owner)!,
      stored({ ...createDefaultAudioPreferences(), callVolume: 65 }),
    );
    const event = new Event("storage");
    Object.assign(event, {
      key: audioPreferencesKey(owner),
      newValue: localStorage.getItem(audioPreferencesKey(owner)!),
    });
    window.dispatchEvent(event);
    expect(listener).toHaveBeenCalledOnce();
    expect(loadPreferences(owner).callVolume).toBe(65);
    unsubscribe();
  });

  it("logout preserves only valid audio records and removes diagnostic storage", () => {
    savePreferences(
      withParticipantVolume(loadPreferences(owner), member, 350),
      owner,
    );
    localStorage.setItem(
      "simplewatch.audio-preferences.v2:not-an-account",
      "unsafe",
    );
    localStorage.setItem(
      audioPreferencesKey(otherOwner)!,
      JSON.stringify({ token: "secret" }),
    );
    localStorage.setItem("simplewatch.token", "secret");
    localStorage.setItem("unrelated.app", "preserve");
    sessionStorage.setItem("simplewatch.room-state", "private");
    sessionStorage.setItem("simplewatch.playback-trace", "private");
    sessionStorage.setItem("unrelated.app", "preserve");
    purgeNonAudioStorage();
    expect(loadPreferences(owner).participantVolumes[member]).toBe(350);
    expect(localStorage.length).toBe(2);
    expect(localStorage.getItem("unrelated.app")).toBe("preserve");
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.getItem("unrelated.app")).toBe("preserve");
  });

  it("reset clears every account and notifies microphone owners to stop capture", () => {
    savePreferences({ ...loadPreferences(owner), callVolume: 90 }, owner);
    savePreferences(
      { ...loadPreferences(otherOwner), callVolume: 75 },
      otherOwner,
    );
    const stopCapture = vi.fn();
    const unsubscribe = subscribeAudioPreferenceResets(stopCapture);
    clearAudioPreferences();
    expect(stopCapture).toHaveBeenCalledOnce();
    expect(loadPreferences(owner).callVolume).toBe(50);
    expect(loadPreferences(otherOwner).callVolume).toBe(50);
    expect(localStorage.length).toBe(0);
    unsubscribe();
  });
});
