import type {
  LiveCadence,
  LiveFrameClock,
  MotionSummary,
} from "./live-frame-clock.js";

export type LiveHealth = "good" | "degraded" | "poor" | "unknown";

export interface LiveViewerStats {
  /** Incoming RTP codec, not the publisher setting or the SDP capabilities. */
  readonly videoCodec?: "H264" | "H265" | null;
  readonly bitrateMbps: number | null;
  /** Audio RTP payload delivered to this browser, not the OBS encoder setting. */
  readonly audioKbps: number | null;
  readonly audioLossPercent?: number | null;
  readonly audioConcealmentPercent?: number | null;
  readonly audioStretchPercent?: number | null;
  readonly freezes: number | null;
  readonly packetLossPercent: number | null;
  readonly rttMs: number | null;
  readonly jitterMs: number | null;
  readonly jitterBufferMs: number | null;
  readonly minimumBufferMs: number | null;
  /** Local-only window diagnostics; absent counters do not imply zero delay. */
  readonly targetBufferMs?: number | null;
  readonly decodeMs?: number | null;
  readonly interFrameStdDevMs?: number | null;
  readonly cadence?: LiveCadence | null;
  readonly motion?: MotionSummary | null;
  /** Actual render rate when available, otherwise decoded rate; never an assumed source FPS. */
  readonly framesPerSecond: number | null;
  readonly receivedFramesPerSecond: number | null;
  readonly decodedFramesPerSecond: number | null;
  readonly droppedFramesPerSecond: number | null;
  readonly renderedFramesPerSecond: number | null;
  readonly videoBytesReceived: number | null;
  readonly videoDataGrowing: boolean;
  readonly protocol: string;
  readonly health: LiveHealth;
}

// A stable, closed inspector must not turn every RTC sample into a render
// of the entire player. Keep all health transitions visible immediately.
export function liveDisplayChanged(
  previous: LiveViewerStats | null,
  next: LiveViewerStats,
) {
  return (
    !previous ||
    previous.videoCodec !== next.videoCodec ||
    previous.health !== next.health ||
    (previous.freezes ?? 0) > 0 !== (next.freezes ?? 0) > 0 ||
    (previous.packetLossPercent ?? 0) > 0 !==
      (next.packetLossPercent ?? 0) > 0 ||
    (previous.rttMs === null) !== (next.rttMs === null) ||
    [250, 400].some(
      (cutoff) =>
        (previous.rttMs ?? 0) >= cutoff !== (next.rttMs ?? 0) >= cutoff,
    )
  );
}

export interface LiveSampleContext {
  readonly generation: string | number;
  readonly atMs: number;
  readonly renderedFrames: number | null;
  /** System PiP may draw without advancing the document's frame callbacks. */
  readonly nativeSurface?: boolean;
  readonly cadence?: Pick<LiveFrameClock, "takeCadence"> &
    Partial<Pick<LiveFrameClock, "motion">>;
}

interface Sample {
  readonly id: string;
  readonly atMs: number;
  readonly renderedAtMs: number;
  readonly bytes: number | null;
  readonly packets: number | null;
  readonly lost: number | null;
  readonly received: number | null;
  readonly decoded: number | null;
  readonly dropped: number | null;
  readonly rendered: number | null;
  readonly bufferDelay: number | null;
  readonly minimumDelay: number | null;
  readonly targetDelay: number | null;
  readonly decodeTime: number | null;
  readonly framesRendered: number | null;
  readonly interFrameDelay: number | null;
  readonly squaredInterFrameDelay: number | null;
  readonly emitted: number | null;
  readonly freezes: number | null;
}

interface AudioSample {
  readonly packets: number | null;
  readonly lost: number | null;
  readonly samples: number | null;
  readonly concealed: number | null;
  readonly inserted: number | null;
  readonly removed: number | null;
  readonly id: string;
  readonly atMs: number;
  readonly bytes: number | null;
}

type StatsPeer = Pick<RTCPeerConnection, "getStats">;
type ReportEntry = RTCStats & Record<string, unknown>;

/** One request in flight, including across reader replacement. Late results cannot publish. */
export class LiveStatsSampler {
  private peer: StatsPeer | null = null;
  private generation: LiveSampleContext["generation"] | null = null;
  private epoch = 0;
  private busy = false;
  private previous: Sample | null = null;
  private previousAudio: AudioSample | null = null;
  private attemptedAtMs: number | null = null;

  public reset(): void {
    this.epoch += 1;
    this.peer = null;
    this.generation = null;
    this.previous = null;
    this.previousAudio = null;
    this.attemptedAtMs = null;
  }

  public async sample(
    peer: StatsPeer,
    context: LiveSampleContext,
  ): Promise<LiveViewerStats | null> {
    if (this.peer !== peer || this.generation !== context.generation) {
      this.reset();
      this.peer = peer;
      this.generation = context.generation;
    }
    if (this.busy) return null;
    if (
      this.attemptedAtMs !== null &&
      context.atMs >= this.attemptedAtMs &&
      context.atMs - this.attemptedAtMs < 1_000
    )
      return null;
    this.attemptedAtMs = context.atMs;
    this.busy = true;
    const epoch = this.epoch;
    try {
      // Align with the page frame counter before awaiting getStats. Throttled
      // calls above must not consume an interval or discard a boundary frame.
      const cadence = context.cadence?.takeCadence() ?? null;
      const motion = context.cadence?.motion?.(context.atMs) ?? null;
      const report = await peer.getStats();
      if (epoch !== this.epoch) return null;
      return this.consume(report, context, cadence, motion);
    } catch {
      if (epoch === this.epoch) {
        this.previous = null;
        this.previousAudio = null;
      }
      return null;
    } finally {
      this.busy = false;
    }
  }

  private consume(
    report: RTCStatsReport,
    context: LiveSampleContext,
    cadence: LiveCadence | null,
    motion: MotionSummary | null,
  ): LiveViewerStats | null {
    const videos: ReportEntry[] = [];
    const audios: ReportEntry[] = [];
    report.forEach((raw) => {
      const entry = raw as ReportEntry;
      if (entry.type !== "inbound-rtp" || entry.isRemote === true) return;
      const kind = entry.kind ?? entry.mediaType;
      if (kind === "video") videos.push(entry);
      if (kind === "audio") audios.push(entry);
    });
    // The program carries exactly one video track. An ambiguous report is not evidence.
    if (videos.length !== 1) {
      this.previous = null;
      this.previousAudio = null;
      return null;
    }
    const video = videos[0]!;
    const codec =
      typeof video.codecId === "string"
        ? (report.get(video.codecId) as ReportEntry | undefined)
        : undefined;
    const mime =
      codec?.type === "codec" && typeof codec.mimeType === "string"
        ? codec.mimeType.toLowerCase()
        : null;
    const videoCodec =
      mime === "video/h265" || mime === "video/hevc"
        ? "H265"
        : mime === "video/h264"
          ? "H264"
          : null;
    const sample: Sample = {
      id: `${video.id}:${typeof video.ssrc === "number" || typeof video.ssrc === "string" ? video.ssrc : ""}`,
      atMs: finite(video.timestamp) ?? context.atMs,
      renderedAtMs: context.atMs,
      bytes: finite(video.bytesReceived),
      packets: finite(video.packetsReceived),
      lost: finite(video.packetsLost),
      received: finite(video.framesReceived),
      decoded: finite(video.framesDecoded),
      dropped: finite(video.framesDropped),
      rendered: context.nativeSurface ? null : finite(context.renderedFrames),
      bufferDelay: finite(video.jitterBufferDelay),
      minimumDelay: finite(video.jitterBufferMinimumDelay),
      targetDelay: finite(video.jitterBufferTargetDelay),
      decodeTime: finite(video.totalDecodeTime),
      framesRendered: context.nativeSurface
        ? null
        : finite(video.framesRendered),
      interFrameDelay: finite(video.totalInterFrameDelay),
      squaredInterFrameDelay: finite(video.totalSquaredInterFrameDelay),
      emitted: finite(video.jitterBufferEmittedCount),
      freezes: context.nativeSurface ? null : finite(video.freezeCount),
    };
    const audio = audios.length === 1 ? audios[0] : undefined;
    const lastAudio = this.previousAudio;
    const currentAudio = audio
      ? {
          id: `${audio.id}:${typeof audio.ssrc === "number" || typeof audio.ssrc === "string" ? audio.ssrc : ""}`,
          atMs: finite(audio.timestamp) ?? context.atMs,
          bytes: finite(audio.bytesReceived),
          packets: finite(audio.packetsReceived),
          lost: finite(audio.packetsLost),
          samples: finite(audio.totalSamplesReceived),
          concealed: finite(audio.concealedSamples),
          inserted: finite(audio.insertedSamplesForDeceleration),
          removed: finite(audio.removedSamplesForAcceleration),
        }
      : null;
    this.previousAudio = currentAudio;
    const previous = this.previous;
    this.previous = sample;
    const elapsed = previous ? (sample.atMs - previous.atMs) / 1000 : 0;
    const elapsedRender = previous
      ? (sample.renderedAtMs - previous.renderedAtMs) / 1000
      : 0;
    const valid =
      previous !== null &&
      previous.id === sample.id &&
      elapsed > 0 &&
      elapsed <= 5 &&
      elapsedRender > 0 &&
      elapsedRender <= 5 &&
      !countersReset(sample, previous);
    const delta = (key: keyof Omit<Sample, "id" | "atMs" | "renderedAtMs">) =>
      valid ? counterDelta(sample[key], previous[key]) : null;
    const bytes = delta("bytes");
    const audioElapsedMs =
      currentAudio && lastAudio ? currentAudio.atMs - lastAudio.atMs : 0;
    const audioBytes =
      valid &&
      lastAudio &&
      currentAudio &&
      currentAudio.id === lastAudio.id &&
      audioElapsedMs > 0 &&
      audioElapsedMs <= 5000
        ? counterDelta(currentAudio.bytes, lastAudio.bytes)
        : null;
    const audioDelta = (key: keyof Omit<AudioSample, "id" | "atMs">) =>
      audioBytes !== null && lastAudio && currentAudio
        ? counterDelta(currentAudio[key], lastAudio[key])
        : null;
    const audioPackets = audioDelta("packets"),
      audioLost = audioDelta("lost");
    const samples = audioDelta("samples"),
      concealed = audioDelta("concealed");
    const inserted = audioDelta("inserted"),
      removed = audioDelta("removed");
    const received = delta("packets");
    const lost = delta("lost");
    const decodedFramesPerSecond = rate(delta("decoded"), elapsed);
    const renderedFramesPerSecond = rate(delta("rendered"), elapsedRender);
    const emitted = delta("emitted");
    const pair = selectedPair(report, video);
    const candidateId = pair?.localCandidateId;
    const candidate =
      typeof candidateId === "string"
        ? (report.get(candidateId) as ReportEntry | undefined)
        : undefined;
    const protocol =
      typeof candidate?.protocol === "string"
        ? candidate.protocol.toUpperCase()
        : "unknown";
    const packetLossPercent =
      received !== null && lost !== null && received + lost > 0
        ? (lost / (received + lost)) * 100
        : null;
    const rtt = finite(pair?.currentRoundTripTime);
    const jitter = finite(video.jitter);
    const framesPerSecond = renderedFramesPerSecond ?? decodedFramesPerSecond;
    const dropped = delta("dropped");
    const decoded = delta("decoded");
    const freezes = delta("freezes");
    const bufferMs = meanMs(delta("bufferDelay"), emitted);
    return {
      videoCodec,
      bitrateMbps: bytes === null ? null : (bytes * 8) / elapsed / 1_000_000,
      audioLossPercent:
        audioPackets !== null &&
        audioLost !== null &&
        audioPackets + audioLost > 0
          ? (100 * audioLost) / (audioPackets + audioLost)
          : null,
      audioConcealmentPercent:
        samples && concealed !== null && concealed <= samples
          ? (100 * concealed) / samples
          : null,
      audioStretchPercent:
        samples && inserted !== null && removed !== null
          ? (100 * (inserted + removed)) / samples
          : null,
      audioKbps: audioBytes === null ? null : (audioBytes * 8) / audioElapsedMs,
      freezes,
      packetLossPercent,
      rttMs: rtt === null ? null : rtt * 1000,
      jitterMs: jitter === null ? null : jitter * 1000,
      jitterBufferMs: bufferMs,
      minimumBufferMs: meanMs(delta("minimumDelay"), emitted),
      targetBufferMs: meanMs(delta("targetDelay"), emitted),
      decodeMs: meanMs(delta("decodeTime"), decoded),
      interFrameStdDevMs: frameDeviationMs(
        delta("framesRendered"),
        delta("interFrameDelay"),
        delta("squaredInterFrameDelay"),
      ),
      cadence: renderedFramesPerSecond !== null ? cadence : null,
      motion: renderedFramesPerSecond !== null ? motion : null,
      framesPerSecond,
      receivedFramesPerSecond: rate(delta("received"), elapsed),
      decodedFramesPerSecond,
      droppedFramesPerSecond: rate(dropped, elapsed),
      renderedFramesPerSecond,
      videoBytesReceived: sample.bytes,
      videoDataGrowing: bytes !== null && bytes > 0,
      protocol,
      health: classifyViewerHealth(
        packetLossPercent,
        rtt === null ? null : rtt * 1000,
        framesPerSecond,
        dropped !== null && decoded !== null && decoded + dropped > 0
          ? dropped / (decoded + dropped)
          : null,
        freezes,
        bufferMs,
      ),
    };
  }
}

/** FPS has no universal 27 FPS threshold: a healthy 24 FPS source is valid. */
export function classifyViewerHealth(
  loss: number | null,
  rttMs: number | null,
  framesPerSecond: number | null,
  droppedFraction: number | null = null,
  freezes: number | null = null,
  bufferMs: number | null = null,
): LiveHealth {
  if (
    (loss !== null && loss > 3) ||
    (rttMs !== null && rttMs > 400) ||
    framesPerSecond === 0 ||
    (freezes !== null && freezes > 1) ||
    (bufferMs !== null && bufferMs >= 1000) ||
    (droppedFraction !== null && droppedFraction > 0.2)
  )
    return "poor";
  if (
    (loss !== null && loss > 1) ||
    (rttMs !== null && rttMs > 250) ||
    (freezes !== null && freezes > 0) ||
    (bufferMs !== null && bufferMs >= 500) ||
    (droppedFraction !== null && droppedFraction > 0.05)
  )
    return "degraded";
  return loss !== null && rttMs !== null && framesPerSecond !== null
    ? "good"
    : "unknown";
}

function selectedPair(
  report: RTCStatsReport,
  video: ReportEntry,
): ReportEntry | null {
  const transport =
    typeof video.transportId === "string"
      ? (report.get(video.transportId) as ReportEntry | undefined)
      : undefined;
  let selected = transport?.selectedCandidatePairId;
  if (typeof selected !== "string") {
    const ids: string[] = [];
    report.forEach((entry: ReportEntry) => {
      if (
        entry.type === "transport" &&
        typeof entry.selectedCandidatePairId === "string"
      )
        ids.push(entry.selectedCandidatePairId);
    });
    if (new Set(ids).size === 1) selected = ids[0];
  }
  const pair =
    typeof selected === "string"
      ? (report.get(selected) as ReportEntry | undefined)
      : undefined;
  return pair?.type === "candidate-pair" ? pair : null;
}

function meanMs(seconds: number | null, count: number | null) {
  return seconds !== null && count !== null && count > 0
    ? (seconds / count) * 1000
    : null;
}

/** W3C RTCInboundRtpStreamStats interval variance. Use only the matching
 * RTC render counter, never decoded frames or a page callback count. */
function frameDeviationMs(
  frames: number | null,
  sum: number | null,
  sumSquares: number | null,
) {
  if (frames === null || frames < 2 || !sum || !sumSquares) return null;
  const variance = sumSquares / frames - (sum / frames) ** 2;
  // Rounding cumulative seconds can make a perfectly flat window just negative.
  return variance >= -1e-12 ? Math.sqrt(Math.max(0, variance)) * 1000 : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function counterDelta(
  current: number | null,
  previous: number | null,
): number | null {
  return current !== null && previous !== null && current >= previous
    ? current - previous
    : null;
}

function rate(delta: number | null, elapsed: number): number | null {
  return delta !== null && elapsed > 0 ? delta / elapsed : null;
}

function countersReset(current: Sample, previous: Sample): boolean {
  const keys = [
    "bytes",
    "packets",
    "lost",
    "received",
    "decoded",
    "dropped",
    "rendered",
    "bufferDelay",
    "emitted",
  ] as const;
  return keys.some(
    (key) =>
      current[key] !== null &&
      previous[key] !== null &&
      current[key] < previous[key],
  );
}
