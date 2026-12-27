import type { NoiseLevel, NoiseState } from "./types.js";

const loaded = new WeakMap<AudioContext, Promise<void>>();

function loadProcessor(context: AudioContext): Promise<void> {
  let promise = loaded.get(context);
  if (!promise) {
    promise = context.audioWorklet.addModule("/voice/focus-v1.js", {
      credentials: "omit",
    });
    loaded.set(context, promise);
    void promise.catch(() => loaded.delete(context));
  }
  return promise;
}

/** The input stays on the browser's normal processing path during warm-up.
 * Never reuse buffered samples, worker ports, or gates across microphone runs. */
export class SpeechLine {
  private node: AudioWorkletNode | null = null;
  private worker: Worker | null = null;
  private attached = false;
  private generation = 0;
  private watchdog?: ReturnType<typeof setTimeout>;
  private level: NoiseLevel = 0;
  private open = false;
  private disposed = false;
  private delayed = false;
  private status: NoiseState = "off";

  constructor(
    private readonly context: AudioContext,
    private readonly source: AudioNode,
    private readonly target: AudioNode,
    private readonly channels: 1 | 2,
    private readonly onChange: (state: NoiseState) => void,
  ) {
    source.connect(target);
  }

  private state(next: NoiseState) {
    if (this.disposed || this.status === next) return;
    this.status = next;
    this.onChange(next);
  }

  setLevel(level: NoiseLevel) {
    if (this.disposed || this.level === level) return;
    this.level = level;
    if (level < 2) {
      // Stop inference now, but let the renderer play out the delayed dry
      // signal until it can move to direct sound without cutting a word.
      if (this.node && this.open) {
        this.stopWorker();
        this.node.port.postMessage({ type: "level", level });
      } else this.detach();
      this.state(level === 1 ? "system" : "off");
    } else if (!this.worker) void this.prepare();
    else if (this.attached)
      this.node?.port.postMessage({ type: "level", level });
  }

  setOpen(open: boolean) {
    if (this.open === open || this.disposed) return;
    this.open = open;
    if (this.node && open) this.delayed = this.level >= 2;
    this.node?.port.postMessage({ type: "send", open });
    if (!open && this.attached) this.state("active");
    if (!open && this.level < 2 && this.node) this.detach();
  }

  get hasBufferedSpeech() {
    return this.open && this.delayed && this.node !== null;
  }

  applyDuringPause() {
    if (
      this.open &&
      this.attached &&
      this.level >= 2 &&
      this.status === "waiting"
    )
      this.node?.port.postMessage({ type: "apply" });
  }

  private async prepare() {
    const generation = ++this.generation;
    const existing = this.node;
    const current = () => !this.disposed && this.generation === generation;
    const fail = () => {
      if (!current()) return;
      if (existing && this.node === existing) this.stopWorker();
      else this.detach();
      this.state("fallback");
    };
    try {
      const ctx = this.context;
      if (
        !ctx.audioWorklet ||
        typeof AudioWorkletNode === "undefined" ||
        typeof Worker === "undefined" ||
        ![44100, 48000].includes(ctx.sampleRate)
      ) {
        fail();
        return;
      }
      this.state("loading");
      this.watchdog = setTimeout(fail, 12000);
      const worker = new Worker("/voice/isolate-v1.js", {
        type: "module",
        credentials: "omit",
      });
      this.worker = worker;
      worker.onerror = fail;
      worker.onmessageerror = fail;
      const { port1, port2 } = new MessageChannel();
      const ready = new Promise<void>((resolve) => {
        worker.onmessage = ({ data }) =>
          data === "ready" ? resolve() : fail();
      });
      worker.postMessage({ channels: this.channels, pipe: port1 }, [port1]);
      await Promise.all([ready, loadProcessor(ctx)]);
      if (!current()) {
        port2.close();
        return;
      }
      clearTimeout(this.watchdog);
      const node =
        existing ??
        new AudioWorkletNode(ctx, "sw-voice-focus", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [this.channels],
          channelCount: this.channels,
          channelCountMode: "explicit",
          processorOptions: { channels: this.channels, level: this.level },
        });
      this.node = node;
      node.onprocessorerror = () => {
        if (this.node !== node) return;
        this.detach();
        if (this.level >= 2) this.state("fallback");
      };
      node.port.onmessage = ({ data }) => {
        if (this.node === node && (data === "active" || data === "direct"))
          this.delayed = data === "active";
        if (data === "direct" && this.node === node && this.level < 2)
          this.detach();
        if (!current()) return;
        if (data === "waiting" && this.open && this.level >= 2 && !this.delayed)
          this.state("waiting");
        if (data === "active") this.state("active");
        if (data !== "overload") return;
        this.stopWorker();
        // The renderer continues with aligned system samples, not a gap
        // followed by an abrupt 50 ms jump to the head of the live stream.
        if (this.level >= 2) this.state("fallback");
      };
      node.port.postMessage(
        { type: "pipe", pipe: port2, open: this.open, level: this.level },
        [port2],
      );
      this.attached = true;
      if (!existing) {
        this.source.disconnect(this.target);
        this.source.connect(node);
        node.connect(this.target);
      }
    } catch {
      fail();
    }
  }

  private stopWorker() {
    ++this.generation;
    clearTimeout(this.watchdog);
    this.worker?.terminate();
    this.worker = null;
    this.attached = false;
  }
  private detach() {
    this.stopWorker();
    if (!this.node) return;
    const node = this.node;
    this.node = null;
    this.delayed = false;
    node.port.postMessage({ type: "dispose" });
    node.port.close();
    node.disconnect();
    this.source.disconnect();
    if (!this.disposed) this.source.connect(this.target);
  }
  dispose() {
    this.disposed = true;
    this.detach();
  }
}
