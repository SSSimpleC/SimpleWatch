import type { ConnectionQuality } from "livekit-client";
import { Icon } from "../../components/Prism.js";
import type {
  VoiceDiagnostics,
  VoiceParticipantState,
  VoiceSessionState,
} from "../../voice/types.js";

const ratings = {
  good: { label: "网络良好", bars: 3 },
  fair: { label: "网络中等", bars: 2 },
  poor: { label: "网络较差", bars: 1 },
  unknown: { label: "网络未知", bars: 0 },
};

// Keep the SDK in the lazily loaded voice session.
const qualityRating: Record<ConnectionQuality, keyof typeof ratings> = {
  excellent: "good",
  good: "good",
  poor: "fair",
  lost: "poor",
  unknown: "unknown",
};

interface SeatInput {
  roomQuality?: keyof typeof ratings | undefined;
  online: boolean;
  self: boolean;
  participant: VoiceParticipantState | undefined;
  voice: VoiceSessionState;
  diagnostics: Pick<VoiceDiagnostics, "roundTripTimeMs" | "sampledAtMs"> | null;
  clockRttMs: number | null;
  liveRttMs: number | null;
}

export function seatStatus({
  roomQuality,
  online,
  self,
  participant,
  voice,
  diagnostics,
  clockRttMs,
  liveRttMs,
}: SeatInput) {
  // The screening heartbeat can lapse while the account is still speaking.
  const connected =
    voice.connection === "connected" && (self || participant?.connected);
  const reconnecting = self && voice.connection === "reconnecting";
  const quality = connected
    ? self
      ? voice.localConnectionQuality
      : participant?.connectionQuality
    : null;
  const rating = quality ? qualityRating[quality] : "unknown";
  const signal = online ? (roomQuality ?? "unknown") : "unknown";
  const mic = Boolean(
    connected &&
    rating !== "poor" &&
    (self
      ? voice.microphone === "transmitting" &&
        voice.localMicrophoneEnabled &&
        !voice.microphoneIssue
      : participant?.microphoneEnabled && !participant.muted),
  );
  // Even a receiver's WebRTC transport RTT measures our path to the SFU,
  // not the publisher's. Never assign it to another seat.
  let rtt: number | null = null;
  let source = "";
  if (self) {
    const age =
      diagnostics?.sampledAtMs == null
        ? Infinity
        : Date.now() - diagnostics.sampledAtMs;
    const samples: [string, number | null][] = [
      ["同步", online ? clockRttMs : null],
      ["直播", online ? liveRttMs : null],
      [
        "语音",
        connected && age >= 0 && age < 6000
          ? (diagnostics?.roundTripTimeMs ?? null)
          : null,
      ],
    ];
    for (const [name, ms] of samples) {
      if (
        ms !== null &&
        Number.isFinite(ms) &&
        ms >= 0 &&
        (rtt === null || ms > rtt)
      ) {
        rtt = ms;
        source = name;
      }
    }
  }
  // Match the live viewer's latency thresholds. A low RTT cannot erase loss.
  let network: keyof typeof ratings = "unknown";
  if (
    signal === "poor" ||
    rating === "poor" ||
    reconnecting ||
    (rtt !== null && rtt >= 400)
  )
    network = "poor";
  else if (
    rating === "fair" ||
    signal === "fair" ||
    (rtt !== null && rtt >= 250)
  )
    network = "fair";
  else if (rating === "good" || signal === "good" || rtt !== null)
    network = "good";

  const label = [
    ratings[network].label,
    rtt !== null && `${source}往返 ${Math.round(rtt)} ms`,
    mic && "已开麦",
  ]
    .filter(Boolean)
    .join(" · ");
  const voiceLink = reconnecting
    ? "语音重连中"
    : !connected
      ? self
        ? "语音未连接"
        : "语音网络未知"
      : rating === "poor"
        ? "语音连接中断"
        : rating === "unknown"
          ? "语音已连接"
          : "语音" + ratings[rating].label;
  const detail = [
    !online && "观影离线",
    signal !== "unknown" &&
      (rtt === null || signal !== "good") &&
      "房间" + ratings[signal].label,
    (connected || self || (online && signal === "unknown")) && voiceLink,
    rtt !== null && `${source}往返 ${Math.round(rtt)} ms`,
    mic && "已开麦",
  ]
    .filter(Boolean)
    .join(" · ");
  const muted = Boolean(
    connected &&
    rating !== "poor" &&
    !mic &&
    (self
      ? voice.microphone === "off" || voice.microphone === "armed"
      : participant && (!participant.microphoneEnabled || participant.muted)),
  );
  return {
    network,
    mic,
    muted,
    label,
    detail: muted ? detail + " · 已闭麦" : detail,
  };
}

export function SeatIndicators({
  network,
  mic,
  muted,
}: ReturnType<typeof seatStatus>) {
  const { bars } = ratings[network];
  return (
    <span aria-hidden="true">
      <span className="room-seat-signal" data-network={network}>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
          {bars === 0 ? (
            <>
              <circle cx="1.5" cy="5" r="1.1" />
              <circle cx="5" cy="5" r="1.1" />
              <circle cx="8.5" cy="5" r="1.1" />
            </>
          ) : (
            <>
              <rect y="6" width="2" height="4" rx="1" />
              <rect
                x="4"
                y="3"
                width="2"
                height="7"
                rx="1"
                opacity={bars >= 2 ? 1 : 0.28}
              />
              <rect
                x="8"
                width="2"
                height="10"
                rx="1"
                opacity={bars >= 3 ? 1 : 0.28}
              />
            </>
          )}
        </svg>
      </span>
      {(mic || muted) && (
        <span className="room-seat-mic" data-on={mic}>
          <Icon name={mic ? "mic" : "mic-off"} size={12} />
        </span>
      )}
    </span>
  );
}
