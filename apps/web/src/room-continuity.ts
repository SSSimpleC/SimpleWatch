import { createContext, useContext, type RefObject } from "react";
import type { AudioPreferenceEdit } from "./preferences.js";

// Only the mounted room can opt in. Never reconstruct a call from a URL,
// history state or a persisted setting on a non-room page.
export interface RoomContinuity {
  away: boolean;
  roomPath: string | null;
  retain: () => void;
  drop: () => void;
  beforeReturn: RefObject<(() => void) | null>;
  pickOnReturn: RefObject<(() => void) | null>;
  releaseRoom: RefObject<((roomId: string) => void) | null>;
  entry: RefObject<((enabled: boolean) => void) | null>;
  mixer: RefObject<((edit: AudioPreferenceEdit) => void) | null>;
  detachForCheck: RefObject<(() => boolean) | null>;
}
export const RoomContinuityContext = createContext<RoomContinuity | null>(null);
export const useRoomContinuity = () => useContext(RoomContinuityContext);
