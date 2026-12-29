/** Page-level WebKit routing, NOT a filter. Do not set playback automatically:
 * it can interrupt other applications. Never claim to know the OS's actual EQ.
 * All getUserMedia entry points, including local mic preview, yield first. */
type SessionHint = { type: string };
type Lease = { session: SessionHint; release: () => void };
let owned: Lease | null = null;
let pending = 0;

function appleSession() {
  try {
    if (typeof navigator === "undefined") return null;
    const mobile =
      /iP(?:ad|hone|od)/i.test(navigator.userAgent) ||
      (navigator.maxTouchPoints > 1 && /Mac/i.test(navigator.platform));
    const session = (navigator as Navigator & { audioSession?: SessionHint })
      .audioSession;
    return mobile && session && typeof session.type === "string"
      ? session
      : null;
  } catch {
    return null;
  }
}

export function hasMediaListening() {
  const session = appleSession();
  return !!session && (session.type === "auto" || owned?.session === session);
}

export function releaseMediaListening() {
  owned?.release();
}

// A cancelled permission prompt can outlive the original VoiceSession.
// Do not allow a new page owner to request playback until it settles.
export async function requestInput(constraints: MediaTrackConstraints) {
  releaseMediaListening();
  pending++;
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: constraints,
      video: false,
    });
  } finally {
    pending--;
  }
}

export function tryMediaListening(onRelease: () => void): (() => void) | null {
  if (pending || owned || document.visibilityState !== "visible") return null;
  const session = appleSession();
  if (!session) return null;
  try {
    if (session.type !== "auto") return null;
    session.type = "playback";
    // WebKit may silently ignore a request with an incompatible permissions policy.
    if (session.type !== "playback") return null;
  } catch {
    return null;
  }
  const release = () => {
    if (owned?.release !== release) return;
    owned = null;
    try {
      if (session.type === "playback") session.type = "auto";
    } catch {
      // Never block closing a track or releasing the voice session.
    }
    onRelease();
  };
  owned = { session, release };
  return release;
}
