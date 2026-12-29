import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceAudioGraph } from "../src/voice/audio-graph.js";
import { VoiceSession } from "../src/voice/session.js";
import { ChannelEntryCues } from "../src/voice/sound-cues.js";
import {
  FakeAudioContext,
  FakeAudioNode,
  FakeAudioParam,
  FakeRoom,
  installVoiceBrowser,
} from "./voice-fakes.js";

vi.mock("livekit-client", async () => {
  const fake = await import("./voice-fakes.js");
  return {
    Room: fake.FakeRoom,
    LocalAudioTrack: fake.FakeLocalAudioTrack,
    RoomEvent: fake.fakeRoomEvents,
    Track: { Kind: { Audio: "audio" }, Source: { Microphone: "microphone" } },
  };
});

const seat = (id: string) => ({ id, accountId: id, nickname: id });
const members = [seat("already-here"), seat("self")];
let browser: ReturnType<typeof installVoiceBrowser>;
let owner: VoiceSession | undefined;
beforeEach(() => {
  browser = installVoiceBrowser();
});
afterEach(async () => {
  await owner?.disconnect();
  owner = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("channel entry notifications", () => {
  it("announces only self on first snapshot, then each new seat exactly once", () => {
    const entries = new ChannelEntryCues();
    entries.observe("room", "self", members, true);
    entries.observe("room", "self", members, true);
    expect(entries.drain()).toEqual(["entry"]);
    const next = [...members, seat("a"), seat("b")];
    entries.observe("room", "self", next, true);
    expect(entries.drain()).toEqual(["entry", "entry"]);
    entries.observe("room", "self", members, true);
    entries.observe(
      "room",
      "self",
      next.map((m) => ({ ...m, online: true })),
      true,
    );
    expect(entries.drain()).toEqual([]);
    entries.observe("room", "new-seat", [...next, seat("new-seat")], true);
    expect(entries.drain()).toEqual(["entry"]);
  });

  it("announces a real return but not a quick connection handoff", () => {
    const entries = new ChannelEntryCues();
    entries.observe("voice", "self", members, true, 0);
    entries.drain(1);
    entries.observe("voice", "self", [seat("self")], true, 20);
    entries.observe("voice", "self", members, true, 820);
    expect(entries.drain(2025)).toEqual([]);
    entries.observe("voice", "self", [seat("self")], true, 2040);
    expect(entries.nextDelay(2140)).toBe(950);
    expect(entries.drain(3089)).toEqual([]);
    expect(entries.drain(3091)).toEqual(["exit"]);
    expect(entries.drain(3104)).toEqual([]);
    expect(entries.nextDelay()).toBeNull();
    entries.observe("voice", "self", members, true, 10000);
    expect(entries.drain(10010)).toEqual(["entry"]);
  });
  it("drops expired, departed and muted notifications before unlocking audio", () => {
    const entries = new ChannelEntryCues();
    entries.observe("room", "self", members, true, 100);
    entries.observe("room", "self", [...members, seat("gone")], true, 4800);
    entries.observe("room", "self", members, true, 4900);
    expect(entries.drain(5100)).toEqual([]);
    const next = [...members, seat("silent")];
    entries.observe("room", "self", next, false);
    entries.observe("room", "self", next, true);
    expect(entries.drain()).toEqual([]);
  });
});

class Pulse extends FakeAudioNode {
  playbackRate = new FakeAudioParam();
  buffer: unknown;
  start = vi.fn<(at: number) => void>();
  stop = vi.fn<(at: number) => void>();
  onended: (() => void) | null = null;
}

class CueContext extends FakeAudioContext {
  readonly tones: Pulse[] = [];
  decodeAudioData() {
    return Promise.resolve({ duration: 0.5 });
  }
  createBufferSource() {
    const tone = new Pulse();
    this.tones.push(tone);
    return tone;
  }
}

it("uses two different samples, with two and three reversible notes only on the local voice master", async () => {
  const ctx = new CueContext();
  const graph = new VoiceAudioGraph(ctx as unknown as AudioContext, 50);
  graph.playCue("entry");
  expect(ctx.tones).toHaveLength(0);
  await ctx.resume();
  for (const kind of ["entry", "exit", "open", "close"] as const) {
    ctx.currentTime += 0.7;
    graph.playCue(kind);
    await vi.waitFor(() =>
      expect(ctx.tones.length).toBeGreaterThanOrEqual(
        { entry: 2, exit: 4, open: 7, close: 10 }[kind],
      ),
    );
  }
  const rates = ctx.tones.map((t) => t.playbackRate.value);
  expect(rates.slice(0, 2)).toEqual(rates.slice(2, 4).reverse());
  expect(rates.slice(4, 7)).toEqual(rates.slice(7, 10).reverse());
  expect(rates[0]).toBeLessThan(rates[1]!);
  expect(rates[4]).toBeLessThan(rates[5]!);
  expect(rates[5]).toBeLessThan(rates[6]!);
  let previous = -1;
  for (const [index, tone] of ctx.tones.entries()) {
    const time = tone.start.mock.calls[0]![0];
    expect(time).toBeGreaterThan(previous);
    previous = time;
    expect(tone.start).toHaveBeenCalledWith(time, index < 4 ? 0.25 : 0, 0.232);
    const envelope = ctx.gains[index + 2]!;
    expect(tone.connections).toEqual([envelope]);
    expect(envelope.connections).toEqual([ctx.gains[0]]);
    expect(envelope.gain.writes.at(-1)?.value).toBe(0);
  }
  expect(ctx.destinations).toHaveLength(0);
  ctx.tones[0]!.onended?.();
  expect(ctx.tones[0]!.connections).toHaveLength(0);
  graph.setMasterVolume(0);
  graph.playCue("entry");
  expect(ctx.tones.every((tone) => !tone.connections.length)).toBe(true);
  graph.setMasterVolume(50);
  await graph.setOutputDevice("unavailable");
  graph.playCue("entry");
  expect(ctx.tones).toHaveLength(10);
  await graph.destroy();
});

async function join(enabled = () => true) {
  const entryCues = new ChannelEntryCues();
  entryCues.observe("room", "self", members, true);
  owner = new VoiceSession({
    accountId: "self",
    channelId: "room",
    members,
    entryCues,
    cuesEnabled: enabled,
    settings: {
      masterVolume: 50,
      participantVolumes: {},
      inputDeviceId: "",
      microphoneGain: 100,
      mode: "dialogue",
    },
    onState: vi.fn(),
    getCredentials: () =>
      Promise.resolve({ url: "wss://voice.invalid", token: "fake" }),
  });
  const play = vi.spyOn(VoiceAudioGraph.prototype, "playCue");
  await owner.connect();
  return { session: owner, play, entryCues };
}

describe("voice notifications", () => {
  it("announces actual room increments, not retries or RTC reconnections", async () => {
    const { session, play } = await join();
    expect(play.mock.calls).toEqual([["entry"]]);
    FakeRoom.instances[0]!.emit("reconnecting");
    FakeRoom.instances[0]!.emit("reconnected");
    await session.enableAudio();
    session.updateMembers(members);
    expect(play).toHaveBeenCalledOnce();
    const id = "00000000-1000-4000-8000-000000000002";
    const participant = {
      identity: "v3:" + id + ":" + id,
      audioTrackPublications: new Map(),
    };
    const room = FakeRoom.instances[0]!;
    room.remoteParticipants.set(participant.identity, participant);
    room.emit("participantConnected", participant);
    expect(play).toHaveBeenCalledOnce();
    session.updateMembers([...members, seat(id)]);
    expect(play.mock.calls).toEqual([["entry"], ["entry"]]);
    room.remoteParticipants.delete(participant.identity);
    room.emit("participantDisconnected", participant);
    await vi.waitFor(() => expect(play).toHaveBeenLastCalledWith("exit"), {
      timeout: 2000,
    });
  });

  it.each([false, true])(
    "announces successful local open/close only once (PTT %s)",
    async (ptt) => {
      const { session, play } = await join();
      play.mockClear();
      await session.openMicrophone(ptt, true);
      await session.openMicrophone(ptt, true);
      session.setPushToTalkPressed(true);
      session.setPushToTalkPressed(false);
      await session.closeMicrophone(true);
      await session.closeMicrophone(true);
      expect(play.mock.calls).toEqual([["open"], ["close"]]);
    },
  );

  it("does not replay notifications after enabling them", async () => {
    let enabled = false;
    const { session, play } = await join(() => enabled);
    await session.openMicrophone(false, true);
    await session.closeMicrophone(true);
    enabled = true;
    session.updateMembers(members);
    expect(play).not.toHaveBeenCalled();
  });

  it("does not announce a cancelled publication", async () => {
    const { session, play } = await join();
    play.mockClear();
    let publish!: () => void;
    FakeRoom.publishGate = new Promise((resolve) => {
      publish = resolve;
    });
    const opening = session.openMicrophone(false, true);
    for (let i = 0; i < 24; i++) await Promise.resolve();
    expect(
      FakeRoom.instances[0]!.localParticipant.publishTrack,
    ).toHaveBeenCalledOnce();
    const closing = session.closeMicrophone(true);
    publish();
    await Promise.all([opening, closing]);
    expect(play).not.toHaveBeenCalled();
  });

  it("stays silent on permission failure, automatic restore, device change and teardown", async () => {
    const { session, play } = await join();
    play.mockClear();
    browser.mediaDevices.getUserMedia.mockRejectedValueOnce(
      new DOMException("blocked", "NotAllowedError"),
    );
    await session.openMicrophone(false, true);
    await session.closeMicrophone(true);
    await session.openMicrophone();
    session.updateSettings({
      masterVolume: 50,
      participantVolumes: {},
      inputDeviceId: "other",
      microphoneGain: 100,
      mode: "dialogue",
    });
    await session.closeMicrophone();
    await session.openMicrophone();
    await session.disconnect();
    expect(play).not.toHaveBeenCalled();
  });
});
