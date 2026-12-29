export type MicRate = 80 | 96 | 128;

export function initialMicRate(): 96 | 128 {
  const proto = typeof RTCRtpSender === "function" && RTCRtpSender.prototype;
  return proto &&
    typeof proto.getParameters === "function" &&
    typeof proto.setParameters === "function"
    ? 128
    : 96;
}

// This object belongs to ONE microphone capture, never to a room or a
// shared-audio sender. It cannot unmute, replace or reacquire any track.
// Set a high ceiling in the initial offer; adjust just the one live encoding.
export class MicrophoneRate {
  private sender: RTCRtpSender | undefined;
  private wanted: MicRate;
  private actual: MicRate;
  private updating = false;
  private fixed = false;
  private retired = false;
  private failures = 0;

  constructor(readonly initial: 96 | 128 = initialMicRate()) {
    this.actual = this.wanted = initial;
  }

  get kbps() {
    return this.actual;
  }

  dispose() {
    this.retired = true;
    this.sender = undefined;
  }

  update(sender: RTCRtpSender | undefined, sharing: boolean, verify = false) {
    if (this.retired || !sender || this.initial === 96) return;
    if (sender !== this.sender) {
      this.sender = sender;
      this.fixed = false;
      this.failures = 0;
      verify = true;
    }
    if (this.fixed) return;
    const wanted = sharing ? 80 : 128;
    if (!verify && this.wanted === wanted) return;
    if (wanted !== this.wanted) this.failures = 0;
    this.wanted = wanted;
    if (!this.updating) void this.apply(sender, wanted);
  }

  private async apply(sender: RTCRtpSender, wanted: MicRate) {
    this.updating = true;
    try {
      // Always get a fresh transactionId. Reusing a parameters object across
      // a simultaneous LiveKit publish / unpublish can clobber negotiation.
      const params = sender.getParameters();
      const encoding = params.encodings[0];
      if (!encoding || params.encodings.length !== 1) return;
      const rate = wanted * 1000;
      if (encoding.maxBitrate !== rate) {
        encoding.maxBitrate = rate;
        await sender.setParameters(params);
      }
      if (this.retired || sender !== this.sender) return;
      const readback = sender.getParameters().encodings[0]?.maxBitrate;
      if (readback === 80000 || readback === 96000 || readback === 128000)
        this.actual = (readback / 1000) as MicRate;
      if (readback !== rate) throw new Error("Bitrate change not applied");
      this.failures = 0;
    } catch {
      // An in-flight negotiation can reject one update. The next existing
      // stats tick rechecks. On persistent rejection attempt a fixed 96k
      // once, then keep the working sender without retrying or republishing.
      if (
        !this.retired &&
        sender === this.sender &&
        !this.fixed &&
        this.wanted === wanted &&
        ++this.failures >= 2
      ) {
        this.fixed = true;
        this.wanted = 96;
      }
    } finally {
      this.updating = false;
      if (
        !this.retired &&
        this.sender &&
        (this.sender !== sender || this.wanted !== wanted)
      ) {
        void this.apply(this.sender, this.wanted);
      }
    }
  }
}
