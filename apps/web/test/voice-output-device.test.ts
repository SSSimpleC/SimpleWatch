import { afterEach, describe, expect, it, vi } from "vitest";
import { Track } from "livekit-client";
import {
  MicrophoneGainProcessor,
  supportsVoiceOutputSelection,
  VoiceAudioGraph,
  type VoiceSinkState,
} from "../src/voice/audio-graph.js";
import {
  FakeAudioContext,
  FakeAudioElement,
  FakeMediaTrack,
  installVoiceBrowser,
} from "./voice-fakes.js";

class SinkContext extends FakeAudioContext {
  id = "";
  get sinkId() {
    return this.id;
  }
  readonly route = vi.fn((id: string) => {
    this.id = id;
    this.dispatchEvent(new Event("sinkchange"));
    return Promise.resolve();
  });
  setSinkId(id: string) {
    return this.route(id);
  }
}

class SinkElement extends FakeAudioElement {
  sinkId = "";
  readonly setSinkId = vi.fn((id: string) => {
    this.sinkId = id;
    return Promise.resolve();
  });
}

function routedGraph() {
  const fixture = graphWith(new SinkContext());
  const add = (key: string) => {
    const playback = new SinkElement();
    fixture.document.createElement.mockReturnValueOnce(playback);
    fixture.graph.addTrack(
      key,
      new FakeMediaTrack() as unknown as MediaStreamTrack,
      100,
    );
    return playback;
  };
  return { ...fixture, add };
}

function graphWith<T extends FakeAudioContext>(context: T) {
  const browser = installVoiceBrowser();
  const states: VoiceSinkState[] = [];
  const graph = new VoiceAudioGraph(
    context as unknown as AudioContext,
    50,
    undefined,
    (state) => states.push(state),
  );
  return { ...browser, graph, context, states, gate: context.gains[1]!.gain };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("voice-only output device", () => {
  it("mirrors confirmed output on existing and new silent decoder bridges", async () => {
    const { graph, add, mediaDevices } = routedGraph();
    const mic = add("remote-mic");
    expect(mic.setSinkId).not.toHaveBeenCalled();
    const switching = graph.setOutputDevice("phones");
    const during = add("joining");
    expect(during.setSinkId).not.toHaveBeenCalled();
    await switching;
    const shared = add("remote-share");
    const bridges = [mic, during, shared];
    for (const bridge of bridges)
      expect(bridge).toMatchObject({
        sinkId: "phones",
        muted: true,
        defaultMuted: true,
        volume: 0,
      });
    await graph.setOutputDevice("default");
    for (const bridge of bridges) {
      expect(bridge.setSinkId.mock.calls).toEqual([["phones"], [""]]);
      expect(bridge).toMatchObject({
        sinkId: "",
        muted: true,
        defaultMuted: true,
        volume: 0,
      });
      expect(bridge.play).toHaveBeenCalledOnce();
    }
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
    await graph.destroy();
  });

  it("coalesces a slow bridge switch without delaying the audible path or retargeting a detached bridge", async () => {
    const { graph, add, gate, context } = routedGraph();
    const bridge = add("first");
    const detached = add("second");
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    for (const element of [bridge, detached])
      element.setSinkId.mockImplementationOnce(async (id) => {
        await wait;
        element.sinkId = id;
      });
    await graph.setOutputDevice("a");
    await graph.setOutputDevice("b");
    await graph.setOutputDevice("");
    expect(gate.value).toBe(1);
    expect(context.sinkId).toBe("");
    expect(bridge.setSinkId.mock.calls).toEqual([["a"]]);
    graph.removeTrack("second");
    finish();
    await vi.waitFor(() =>
      expect(bridge.setSinkId.mock.calls).toEqual([["a"], [""]]),
    );
    expect(bridge).toMatchObject({ sinkId: "", muted: true, volume: 0 });
    expect(detached.setSinkId).toHaveBeenCalledOnce();
    expect(detached.srcObject).toBeNull();
    await graph.destroy();
  });

  it("isolates bridge rejection and never mirrors an unconfirmed or unavailable route", async () => {
    const { graph, add, gate, context, states } = routedGraph();
    const rejected = add("denied");
    const working = add("working");
    rejected.setSinkId.mockRejectedValueOnce(
      new DOMException("denied", "NotAllowedError"),
    );
    await graph.setOutputDevice("phones");
    expect(states.at(-1)).toBe("selected");
    expect(gate.value).toBe(1);
    expect(graph.playbackBlocked).toBe(false);
    expect(working.sinkId).toBe("phones");
    expect(rejected).toMatchObject({ sinkId: "", muted: true, volume: 0 });
    context.route.mockRejectedValueOnce(
      new DOMException("absent", "NotFoundError"),
    );
    await graph.setOutputDevice("missing");
    expect(gate.value).toBe(0);
    expect(states.at(-1)).toBe("unavailable");
    const joined = add("joined");
    expect(joined.setSinkId).not.toHaveBeenCalled();
    expect(working.setSinkId.mock.calls).toEqual([["phones"]]);
    rejected.setSinkId.mockImplementationOnce(() => {
      throw new Error("not supported");
    });
    await graph.setOutputDevice("external");
    expect(working.sinkId).toBe("external");
    expect(joined.sinkId).toBe("external");
    expect(gate.value).toBe(1);
    expect(rejected).toMatchObject({
      muted: true,
      defaultMuted: true,
      volume: 0,
    });
    await graph.destroy();
  });

  it("keeps unsupported browsers on default only by explicit choice", async () => {
    const { graph, gate, states, window } = graphWith(new FakeAudioContext());
    expect(supportsVoiceOutputSelection()).toBe(false);
    window.AudioContext = SinkContext;
    expect(supportsVoiceOutputSelection()).toBe(true);
    await graph.setOutputDevice("phones");
    graph.setMasterVolume(100);
    expect(gate.value).toBe(0);
    expect(states.at(-1)).toBe("unsupported");
    await graph.setOutputDevice("");
    expect(gate.value).toBe(1);
    expect(states.at(-1)).toBe("default");
    await graph.destroy();
  });

  it("preserves mic capture and silent bridges without element sink support", async () => {
    const { context, graph, states, gate, mediaDevices } = graphWith(
      new SinkContext(),
    );
    const mic = new FakeMediaTrack();
    const processor = new MicrophoneGainProcessor(100, 1);
    await processor.init({
      track: mic as unknown as MediaStreamTrack,
      kind: Track.Kind.Audio,
      audioContext: graph.context,
    });
    processor.setSending(true);
    const outbound = processor.processedTrack;
    const pending = graph.setOutputDevice("phones");
    graph.addTrack(
      "friend",
      new FakeMediaTrack() as unknown as MediaStreamTrack,
      100,
    );
    expect(gate.value).toBe(0);
    graph.setMasterVolume(0);
    await pending;
    expect(gate.value).toBe(0);
    graph.setMasterVolume(50);
    expect(gate.value).toBe(1);
    expect(context.id).toBe("phones");
    await graph.setOutputDevice("default");
    expect(context.route.mock.calls).toEqual([["phones"], [""]]);
    expect(states).toEqual(["switching", "selected", "switching", "default"]);
    expect(context.analysers[0]?.connections).toEqual([context.destination]);
    expect(context.destinations).toHaveLength(1);
    expect(processor.processedTrack).toBe(outbound);
    expect(context.gains[3]?.gain.value).toBe(1);
    expect(mic.stop).not.toHaveBeenCalled();
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(FakeAudioElement.instances).toHaveLength(1);
    expect(FakeAudioElement.instances[0]).toMatchObject({
      muted: true,
      volume: 0,
    });
    await processor.destroy();
    await graph.destroy();
  });

  it.each([
    ["NotAllowedError", "denied"],
    ["NotFoundError", "unavailable"],
    ["InvalidAccessError", "failed"],
    ["NotSupportedError", "unsupported"],
  ])(
    "keeps output closed on %s without switching to default",
    async (name, state) => {
      const { context, graph, gate, states } = graphWith(new SinkContext());
      await graph.setOutputDevice("phones");
      context.route.mockRejectedValueOnce(
        new DOMException("unavailable", name),
      );
      await graph.setOutputDevice("speaker");
      graph.setMasterVolume(100);
      expect(states.at(-1)).toBe(state);
      expect(gate.value).toBe(0);
      expect(context.route.mock.calls).toEqual([["phones"], ["speaker"]]);
      await graph.destroy();
    },
  );

  it("closes immediately on a device list change, revalidates and never auto-recovers a lost sink", async () => {
    const { context, graph, gate, states, mediaDevices } = graphWith(
      new SinkContext(),
    );
    await graph.setOutputDevice("phones");
    mediaDevices.enumerateDevices.mockResolvedValueOnce([
      { kind: "audiooutput", deviceId: "phones" },
    ]);
    mediaDevices.dispatchEvent(new Event("devicechange"));
    expect(gate.value).toBe(0);
    await vi.waitFor(() => expect(states.at(-1)).toBe("selected"));
    expect(gate.value).toBe(1);
    mediaDevices.dispatchEvent(new Event("devicechange"));
    await vi.waitFor(() => expect(states.at(-1)).toBe("unavailable"));
    mediaDevices.dispatchEvent(new Event("devicechange"));
    expect(states.at(-1)).toBe("unavailable");
    expect(gate.value).toBe(0);
    await graph.setOutputDevice("phones");
    expect(gate.value).toBe(0);
    expect(context.route).toHaveBeenCalledOnce();
    await graph.destroy();
  });

  it.each(["sinkchange", "error"])(
    "gates on unexpected %s and cannot be reopened by changing volume",
    async (event) => {
      const { context, graph, gate, states } = graphWith(new SinkContext());
      await graph.setOutputDevice("phones");
      if (event === "sinkchange") context.id = "";
      context.dispatchEvent(new Event(event));
      graph.setMasterVolume(100);
      expect(gate.value).toBe(0);
      expect(states.at(-1)).toBe("unavailable");
      await graph.setOutputDevice("");
      expect(gate.value).toBe(1);
      await graph.destroy();
    },
  );

  it("fails closed when the browser resolves without selecting the requested device", async () => {
    const { context, graph, gate, states } = graphWith(new SinkContext());
    context.route.mockResolvedValueOnce(undefined);
    await graph.setOutputDevice("phones");
    expect(gate.value).toBe(0);
    expect(states.at(-1)).toBe("unavailable");
    await graph.destroy();
  });

  it("serializes in-flight native switches, skips stale ones, and only ungates the last selection", async () => {
    const { context, graph, gate, states } = graphWith(new SinkContext());
    let finish!: () => void;
    context.route.mockImplementationOnce(
      (id) =>
        new Promise<void>((resolve) => {
          finish = () => {
            context.id = id;
            context.dispatchEvent(new Event("sinkchange"));
            resolve();
          };
        }),
    );
    const first = graph.setOutputDevice("a");
    await Promise.resolve();
    const second = graph.setOutputDevice("b");
    const third = graph.setOutputDevice("");
    expect(context.route).toHaveBeenCalledOnce();
    finish();
    await Promise.all([first, second, third]);
    expect(context.route.mock.calls).toEqual([["a"], [""]]);
    expect(states).toEqual(["switching", "switching", "switching", "default"]);
    expect(context.id).toBe("");
    expect(gate.value).toBe(1);
    await graph.destroy();
  });

  it("ignores pending completions and device events after terminal silence", async () => {
    const { context, graph, gate, states, mediaDevices } = graphWith(
      new SinkContext(),
    );
    let finish!: () => void;
    context.route.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const first = graph.setOutputDevice("a");
    await Promise.resolve();
    const second = graph.setOutputDevice("b");
    graph.silenceOutput();
    await graph.destroy();
    context.id = "a";
    finish();
    await Promise.all([first, second]);
    mediaDevices.dispatchEvent(new Event("devicechange"));
    context.dispatchEvent(new Event("error"));
    await graph.setOutputDevice("");
    expect(context.route).toHaveBeenCalledOnce();
    expect(states).toEqual(["switching", "switching"]);
    expect(gate.value).toBe(0);
    expect(context.close).toHaveBeenCalledOnce();
  });
});
