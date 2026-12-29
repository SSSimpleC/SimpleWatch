import { describe, expect, it } from "vitest";
import {
  audibleSpeech,
  ChannelLease,
  ChannelMicrophoneIntent,
  extendVoiceDirectory,
} from "../src/use-room-voice.js";
import {
  createDefaultAudioPreferences,
  programOutputVolume,
} from "../src/preferences.js";
import {
  initialVoiceState,
  type VoiceSessionState,
} from "../src/voice/types.js";

it("adds a newly enabled peer once without muting on a presence reconnect", () => {
  const self = { id: "a", accountId: "a", nickname: "A" };
  const joined = { accountId: "b", nickname: "B" };
  const current = [self];
  expect(extendVoiceDirectory([], [joined])).toEqual([]);
  const merged = extendVoiceDirectory(current, [joined, joined]);
  expect(merged).toEqual([self, { ...joined, id: "b" }]);
  expect(extendVoiceDirectory(merged, [])).toBe(merged);
  expect(extendVoiceDirectory(merged, [self, joined])).toBe(merged);
});

it("ducks only audible voices or your own active mic, even without another speaker event", () => {
  const options = {
    accountId: "me",
    members: [
      { id: "self", accountId: "me", nickname: "Me" },
      { id: "one", accountId: "first", nickname: "One" },
      { id: "two", accountId: null, nickname: "Guest" },
    ],
    preferences: createDefaultAudioPreferences(),
    transientVolumes: { "member:two": 0 },
  };
  const state: VoiceSessionState = {
    ...initialVoiceState,
    connection: "connected",
    output: "running",
  };
  const active = ["one", "two"];
  const prefs = options.preferences;
  prefs.autoDuck = true;
  prefs.duckPercent = 100;
  const level = () =>
    programOutputVolume(prefs, audibleSpeech(active, options, state));
  expect(level()).toBe(0);
  prefs.participantVolumes.first = 0;
  expect(level()).toBe(1);
  options.transientVolumes["member:two"] = 500;
  expect(level()).toBe(0);
  state.output = "interrupted";
  expect(level()).toBe(1);
  state.output = "running";
  state.sink = "unavailable";
  expect(level()).toBe(1);
  state.sink = "selected";
  prefs.callVolume = 0;
  expect(level()).toBe(1);
  active.push("self");
  state.microphone = "transmitting";
  expect(level()).toBe(0);
  state.microphoneIssue = "recovering";
  expect(level()).toBe(1);
  state.microphoneIssue = null;
  state.temporaryMicGain = 0;
  expect(level()).toBe(1);
});

describe("channel ownership", () => {
  it.each([false, true])(
    "a saved leave suppresses first-use microphone restore after reload (PTT %s)",
    (ptt) => {
      const lease = new ChannelLease();
      lease.resume("left");
      expect(lease.previousIdentity).toBeNull();
      expect(lease.microphone.begin(ptt)).toBe(false);
      lease.resume(null);
      expect(lease.microphone.begin(ptt)).toBe(true);
      // A leave during lazy module loading precedes the first begin().
      lease.resume(null);
      lease.release();
      expect(lease.microphone.begin(ptt)).toBe(false);
    },
  );

  it("a cloned tab may resume but cannot release the original tab's grant", () => {
    const lease = new ChannelLease();
    lease.resume("v3:me:original");
    expect(lease.previousIdentity).toBe("v3:me:original");
    expect(lease.release()).toBeNull();
    lease.granted("v3:me:new");
    expect(lease.previousIdentity).toBe("v3:me:new");
    expect(lease.release()).toBe("v3:me:new");
    expect(lease.release()).toBeNull();
  });

  it.each([false, true])(
    "handing back and retrying cannot revive the prior owner's microphone (PTT %s)",
    (ptt) => {
      const lease = new ChannelLease();
      lease.microphone.begin(ptt);
      lease.granted("v3:me:first");
      lease.microphone.opened(ptt);
      lease.release();
      lease.granted("v3:me:returned");
      expect(lease.microphone.begin(ptt)).toBe(false);
      lease.microphone.opened(ptt);
      expect(lease.microphone.begin(ptt)).toBe(true);
    },
  );
});

describe("channel microphone intent", () => {
  it("resets remembered retry intent only on authentication changes", () => {
    const intent = new ChannelMicrophoneIntent();
    expect(intent.begin(false)).toBe(true);
    intent.opened(false);
    expect(intent.begin(false)).toBe(true);
    intent.revoke();
    expect(intent.begin(false)).toBe(false);
    intent.reset();
    expect(intent.begin(false)).toBe(true);
  });
  it("does not consume a future entry preference on a receive-only retry or after a failed open", () => {
    const intent = new ChannelMicrophoneIntent();
    const begin = () => intent.begin(false);
    expect(begin()).toBe(true);
    expect(begin()).toBe(false);
    intent.rememberOnSuccess(1);
    expect(begin()).toBe(false);
    intent.reset();
    expect(intent.begin(false)).toBe(true);
  });

  it("allows a retry only after success, in the same mode, until revoked", () => {
    const intent = new ChannelMicrophoneIntent();
    const begin = (ptt: boolean) => intent.begin(ptt);
    begin(true);
    intent.opened(true);
    expect(begin(false)).toBe(false);
    intent.opened(false);
    expect(begin(false)).toBe(true);
    expect(begin(false)).toBe(false);
    intent.opened(false);
    intent.revoke();
    expect(begin(false)).toBe(false);
  });

  it("carries only an unfinished manual open through consecutive source changes", () => {
    const intent = new ChannelMicrophoneIntent();
    intent.begin(false);
    intent.rememberOnSuccess(1);
    expect(intent.shouldRemember(1)).toBe(true);
    intent.rememberOnSuccess(2);
    expect(intent.shouldRemember(1)).toBe(false);
    expect(intent.shouldRemember(2)).toBe(true);
    intent.opened(false);
    expect(intent.shouldRemember(2)).toBe(false);
    intent.revoke();
    expect(intent.shouldRemember(3)).toBe(false);
    expect(intent.shouldRemember(4)).toBe(false);
  });
});
