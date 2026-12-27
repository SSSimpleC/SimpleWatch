import {
  isProgramInPictureInPicture,
  observePictureInPicture,
} from "./picture-in-picture.js";

type Handler = (action: "play" | "pause") => void;

/** Only bind while this exact video owns system PiP. A DOM pause can mean
 * EOF, audio interruption or a controller prime; it is never a room command.
 * Unsupported browsers keep their native controls and page fallback. */
export function bindPipPlayback(
  video: HTMLVideoElement,
  session: MediaSession | undefined,
  run: Handler,
) {
  if (!session || typeof session.setActionHandler !== "function")
    return () => {};
  let owner: symbol | null = null;
  const registered: ("play" | "pause")[] = [];
  const release = () => {
    owner = null;
    for (const action of registered.splice(0)) {
      try {
        session.setActionHandler(action, null);
      } catch {
        /* Unsupported action. */
      }
    }
  };
  const refresh = () => {
    if (!isProgramInPictureInPicture(video)) {
      release();
      return;
    }
    if (owner) return;
    const token = Symbol();
    owner = token;
    try {
      for (const action of ["play", "pause"] as const) {
        session.setActionHandler(action, () => {
          if (
            token === owner &&
            video.isConnected &&
            isProgramInPictureInPicture(video)
          )
            run(action);
        });
        registered.push(action);
      }
    } catch {
      release();
    }
  };
  const off = observePictureInPicture(video, refresh);
  refresh();
  return () => {
    off();
    release();
  };
}
