import { create } from "zustand";

// This marker contains no account or credential, only an opaque operation id.
// It survives a reload, including a new tab opened while logout is offline.
export const sessionMarkerKey = "simplewatch:browser-session.v2";
const logoutFence = "simplewatch.logout.pending";

export function readSessionMarker(): string | null {
  try {
    return localStorage.getItem(sessionMarkerKey);
  } catch {
    return null;
  }
}

export function sessionRestoreBlocked() {
  if (readSessionMarker()?.startsWith("out:")) return true;
  try {
    return sessionStorage.getItem(logoutFence) === "1";
  } catch {
    return false;
  }
}

export function markSessionChange(kind: "in" | "out") {
  const marker = kind + ":" + crypto.randomUUID();
  try {
    localStorage.setItem(sessionMarkerKey, marker);
  } catch {
    // BroadcastChannel still releases other open tabs without Web Storage.
  }
  try {
    if (kind === "out") sessionStorage.setItem(logoutFence, "1");
    else sessionStorage.removeItem(logoutFence);
  } catch {
    // The live document still keeps signedOut.
  }
  return marker;
}

export function confirmSessionLogout(marker: string) {
  try {
    if (readSessionMarker() === marker)
      localStorage.removeItem(sessionMarkerKey);
  } catch {
    // Remain fenced until an explicit login when storage becomes available.
  }
  try {
    sessionStorage.removeItem(logoutFence);
  } catch {
    // A stale fence can only require a new explicit login.
  }
}

interface SessionState {
  signedOut: boolean;
  logoutUnconfirmed: boolean;
  logoutRevision: number;
  account: { id: string; username: string; role: "host" | "viewer" } | null;
  adminCsrf: string | null;
  roomCsrf: string | null;
  memberId: string | null;
  setAdminCsrf(this: void, value: string | null): void;
  setRoomCsrf(this: void, value: string | null): void;
  setMemberId(this: void, value: string | null): void;
  setAccount(this: void, value: SessionState["account"]): void;
  clear(this: void, signedOut?: boolean): void;
}

export const useSession = create<SessionState>((set) => ({
  signedOut: sessionRestoreBlocked(),
  logoutUnconfirmed: false,
  logoutRevision: 0,
  account: null,
  adminCsrf: null,
  roomCsrf: null,
  memberId: null,
  setAdminCsrf: (adminCsrf) => set({ adminCsrf, roomCsrf: adminCsrf }),
  setRoomCsrf: (roomCsrf) => set({ roomCsrf, adminCsrf: roomCsrf }),
  setMemberId: (memberId) => set({ memberId }),
  setAccount: (account) =>
    set({ account, signedOut: false, logoutUnconfirmed: false }),
  clear: (signedOut = false) =>
    set((state) => ({
      signedOut,
      logoutUnconfirmed: false,
      logoutRevision: state.logoutRevision + Number(signedOut),
      account: null,
      adminCsrf: null,
      roomCsrf: null,
      memberId: null,
    })),
}));
