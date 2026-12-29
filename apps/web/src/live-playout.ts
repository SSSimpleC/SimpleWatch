type Receiver = Pick<RTCRtpReceiver, "jitterBufferTarget" | "track">;
type Peer = Pick<RTCPeerConnection, "getReceivers">;
export type Playout = "auto" | "smooth";
export const smoothTargetMs = 65;

// Only the two receivers of the viewer's WHEP peer. Never touch the
// microphone, music, publisher, or VOD. The UA still chooses real delay.
function receivers(peer: Peer | null): Receiver[] | null {
  try {
    const active = peer
      ?.getReceivers()
      .filter(({ track }) => track.readyState === "live");
    if (
      !active ||
      active.length !== 2 ||
      !active.every((r) => "jitterBufferTarget" in r) ||
      !active.some((r) => r.track.kind === "audio") ||
      !active.some((r) => r.track.kind === "video")
    )
      return null;
    return active;
  } catch {
    return null;
  }
}

export function supportsPlayout(peer: Peer | null) {
  return !!receivers(peer);
}

// Only commit the selection when BOTH setters round-trip. WebKit builds
// can expose a property but reject it on some codecs or tracks.
export function changePlayout(peer: Peer | null, mode: Playout) {
  const active = receivers(peer);
  if (!active) return false;
  const target = mode === "smooth" ? smoothTargetMs : null;
  const touched = new Map<Receiver, number | null>();
  try {
    for (const receiver of active) {
      const original = receiver.jitterBufferTarget;
      if (original === target) continue;
      touched.set(receiver, original);
      receiver.jitterBufferTarget = target;
      if (receiver.jitterBufferTarget !== target)
        throw new Error("Target ignored");
    }
    return true;
  } catch {
    for (const [receiver, old] of touched) {
      try {
        receiver.jitterBufferTarget = old;
      } catch {
        /* Retired receiver. */
      }
    }
    return false;
  }
}
