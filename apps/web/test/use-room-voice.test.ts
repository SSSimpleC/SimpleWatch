import { describe, expect, it, vi } from "vitest";
import { audibleSpeech, SeatMicrophoneIntent } from "../src/use-room-voice.js";
import {
  createDefaultAudioPreferences,
  programOutputVolume,
} from "../src/preferences.js";
import {
  initialVoiceState,
  type VoiceSessionState,
} from "../src/voice/types.js";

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

describe("seat microphone intent", () => {
  it("invalidates a pending open across an immediate tool visit and return", () => {
    const intent = new SeatMicrophoneIntent();
    intent.begin("account", "room", "member", false);
    const command = { current: 3 };
    const pending = command.current;
    intent.rememberOnSuccess(pending);
    const closeMicrophone = vi.fn(async () => {});
    intent.enterTools(
      {
        getState: () => ({ ...initialVoiceState, microphone: "requesting" }),
        closeMicrophone,
        setPushToTalkPressed: vi.fn(),
      },
      command,
    );
    expect(closeMicrophone).toHaveBeenCalledOnce();
    expect(command.current).not.toBe(pending);
    expect(intent.shouldRemember(pending)).toBe(false);
    expect(intent.begin("account", "room", "member", false)).toBe(false);
    expect(intent.begin("account", "next", "member", false)).toBe(true);
  });

  it.each(["armed", "transmitting"] as const)(
    "preserves an established %s microphone and its retry intent on tool entry",
    (microphone) => {
      const intent = new SeatMicrophoneIntent();
      const ptt = microphone === "armed";
      intent.begin("account", "room", "member", ptt);
      intent.opened(ptt);
      const closeMicrophone = vi.fn(async () => {});
      const setPushToTalkPressed = vi.fn();
      intent.enterTools(
        {
          getState: () => ({
            ...initialVoiceState,
            connection: "reconnecting",
            microphone,
          }),
          closeMicrophone,
          setPushToTalkPressed,
        },
        { current: 3 },
      );
      expect(closeMicrophone).not.toHaveBeenCalled();
      expect(setPushToTalkPressed).toHaveBeenCalledWith(false);
      expect(intent.begin("account", "room", "member", ptt)).toBe(true);
    },
  );

  it("does not consume a future entry preference on a receive-only retry or after a failed open", () => {
    const intent = new SeatMicrophoneIntent();
    const begin = () => intent.begin("account", "room", "member", false);
    expect(begin()).toBe(true);
    expect(begin()).toBe(false);
    intent.rememberOnSuccess(1);
    expect(begin()).toBe(false);
    expect(intent.begin("account", "next-room", "next-member", false)).toBe(
      true,
    );
  });

  it("allows a retry only after success, in the same mode, until revoked", () => {
    const intent = new SeatMicrophoneIntent();
    const begin = (ptt: boolean) =>
      intent.begin("account", "room", "member", ptt);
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
    const intent = new SeatMicrophoneIntent();
    intent.begin("account", "room", "member", false);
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
