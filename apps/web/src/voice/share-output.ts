import { setVoiceGain } from "./audio-graph.js";
import { volumeGain } from "./policy.js";
import { connectStereoGuard } from "./stereo-guard.js";

// The only outgoing graph for one OS selection. No path to local speakers,
// speech processing, microphone, other participants, or the programme mix.
export function routeShare(
  context: AudioContext,
  raw: MediaStreamTrack,
  initial: number,
) {
  const source = context.createMediaStreamSource(new MediaStream([raw]));
  const gain = context.createGain();
  const destination = context.createMediaStreamDestination();
  const track = destination.stream.getAudioTracks()[0];
  let detach: (() => void) | undefined;
  let released = false;
  let last = -1;
  function adjust(volume: number) {
    const next = volumeGain(volume, 200);
    if (released || last === next) return;
    setVoiceGain(gain.gain, next, context.currentTime, last === -1);
    last = next;
  }
  function close() {
    if (released) return;
    released = true;
    if (track?.readyState === "live") track.stop();
    source.disconnect();
    detach?.();
    destination.disconnect();
  }
  try {
    if (
      !track ||
      track.readyState !== "live" ||
      (track.getSettings().channelCount ?? 2) !== 2
    )
      throw new Error("Stereo output unavailable");
    destination.channelCount = 2;
    destination.channelCountMode = "explicit";
    adjust(initial);
    try {
      if ("contentHint" in track) track.contentHint = "music";
    } catch {
      // The encoder hint is optional. Stereo must not depend on its support.
    }
    detach = connectStereoGuard(context, gain, destination);
    source.connect(gain);
    return { track, adjust, close };
  } catch (error) {
    close();
    throw error;
  }
}
