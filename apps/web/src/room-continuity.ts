import { createContext, useContext, type RefObject } from "react";

// Only the mounted room can opt in. Never reconstruct playback from a URL,
// history state or a persisted setting on a non-room page.
export interface RoomContinuity {
  away: boolean;
  roomPath: string | null;
  retain: () => void;
  drop: () => void;
  beforeReturn: RefObject<(() => void) | null>;
  pickOnReturn: RefObject<(() => void) | null>;
  releaseRoom: RefObject<((roomId: string) => void) | null>;
}
export const RoomContinuityContext = createContext<RoomContinuity | null>(null);
export const useRoomContinuity = () => useContext(RoomContinuityContext);
