export type VoiceSinkState =
  | "default"
  | "switching"
  | "selected"
  | "unavailable"
  | "unsupported"
  | "denied"
  | "failed";

export const sinkWarning: Partial<Record<VoiceSinkState, string>> = {
  denied: "没有收听设备的访问权限。",
  unsupported: "本浏览器无法单独指定收听设备。",
  unavailable: "收听设备已断开。",
  failed: "无法切换收听设备。",
};

// Web Audio sink selection may be absent even when HTMLMediaElement supports it.
interface SinkContext extends AudioContext {
  readonly sinkId: string | { type: "none" };
  setSinkId(id: string): Promise<void>;
}

function canRoute(context: AudioContext): context is SinkContext {
  return (
    "setSinkId" in context &&
    typeof context.setSinkId === "function" &&
    "sinkId" in context
  );
}

export function supportsVoiceOutputSelection(): boolean {
  return (
    typeof window !== "undefined" &&
    !!window.AudioContext &&
    canRoute(window.AudioContext.prototype)
  );
}

function sinkFailure(error: unknown): VoiceSinkState {
  switch (error instanceof Error ? error.name : "") {
    case "SecurityError":
    case "NotAllowedError":
      return "denied";
    case "NotSupportedError":
      return "unsupported";
    case "NotFoundError":
      return "unavailable";
    default:
      return "failed";
  }
}

/** One native sink for the remote mix. Never attach a second audible element. */
export class VoiceOutputDevice {
  private state: VoiceSinkState = "default";
  private requested = "";
  private revision = 0;
  private pending = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly context: AudioContext,
    private readonly publish: (state: VoiceSinkState) => void,
  ) {
    context.addEventListener("sinkchange", this.onSinkChange);
    context.addEventListener("error", this.onSinkError);
    navigator.mediaDevices?.addEventListener?.(
      "devicechange",
      this.onDevicesChange,
    );
  }

  get audible(): boolean {
    return (
      !this.stopped && (this.state === "default" || this.state === "selected")
    );
  }

  /** Empty string means the default route; null means no confirmed route. */
  get confirmedSinkId(): string | null {
    return this.audible ? this.requested : null;
  }

  private update(state: VoiceSinkState): void {
    this.state = state;
    this.publish(state);
  }

  select(deviceId: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const id = deviceId === "default" ? "" : deviceId;
    if (!id && this.state === "default") {
      this.update("default");
      return Promise.resolve();
    }
    this.requested = id;
    const revision = ++this.revision;
    // Close the gate synchronously, including before the first track subscription.
    // Serialise native operations: a late, superseded setSinkId can still change
    // the real hardware after its UI request has already been discarded.
    this.pending = this.pending.then(async () => {
      if (revision !== this.revision) return;
      let state: VoiceSinkState;
      try {
        state = await this.route(id);
      } catch (error) {
        state = sinkFailure(error);
      }
      if (revision === this.revision) this.update(state);
    });
    this.update("switching");
    return this.pending;
  }

  private async route(id: string): Promise<VoiceSinkState> {
    const context = this.context;
    if (!canRoute(context)) return id ? "unsupported" : "default";
    if (context.sinkId !== id) {
      await context.setSinkId(id);
    } else if (id) {
      // setSinkId(currentId) is a no-op, even if that device was just unplugged.
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (!devices.some((d) => d.kind === "audiooutput" && d.deviceId === id))
        return "unavailable";
    }
    if (context.sinkId !== id) return "unavailable";
    return id ? "selected" : "default";
  }

  private readonly onDevicesChange = (): void => {
    if (
      this.requested &&
      (this.state === "selected" || this.state === "switching")
    )
      void this.select(this.requested);
  };

  private readonly onSinkChange = (): void => {
    if (
      this.state === "selected" &&
      canRoute(this.context) &&
      this.context.sinkId !== this.requested
    )
      this.onSinkError();
  };

  private readonly onSinkError = (): void => {
    if (
      !this.requested ||
      (this.state !== "selected" && this.state !== "switching")
    )
      return;
    ++this.revision;
    this.update("unavailable");
  };

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    ++this.revision;
    this.context.removeEventListener("sinkchange", this.onSinkChange);
    this.context.removeEventListener("error", this.onSinkError);
    navigator.mediaDevices?.removeEventListener?.(
      "devicechange",
      this.onDevicesChange,
    );
  }
}
