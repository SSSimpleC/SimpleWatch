import { api, ApiError, type AccountSession } from "../../api.js";
import { refreshSeat } from "../../refresh-seat.js";

interface Seat {
  account: AccountSession["account"] | null;
  roomId: string;
  memberId: string | null;
  stamp: string | null;
  current(): boolean;
  accept(csrf: string): void;
}

type Action =
  | { kind: "leave" }
  | { kind: "admin-close" }
  | { kind: "close"; body?: string }
  | { kind: "watch"; revision: number };

function changed() {
  return new ApiError(409, "SESSION_CHANGED", "席位或节目已变化，请重新确认");
}

// Restricted to routes whose CSRF check precedes the action. No automatic
// replay of an ambiguous response, other errors, room replacement or takeover.
export async function requestInSeat<T>(
  seat: Seat,
  action: Action,
  csrf: string,
  signal: AbortSignal,
): Promise<T> {
  const path = `/api/v1/rooms/${seat.roomId}`;
  function send(token: string) {
    signal.throwIfAborted();
    if (!seat.current()) throw changed();
    const headers = { "x-csrf-token": token };
    switch (action.kind) {
      case "admin-close":
        return api<T>(path, {
          method: "PATCH",
          signal,
          body: JSON.stringify({ close: true }),
          headers: {
            ...headers,
            ...(seat.stamp ? { "x-expected-seat": seat.stamp } : {}),
          },
        });
      case "leave":
        return api<T>(path + "/leave", { method: "POST", headers, signal });
      case "close":
        return api<T>(path, {
          method: "DELETE",
          headers,
          signal,
          ...(action.body ? { body: action.body } : {}),
        });
      case "watch":
        return api<T>(path + "/credentials", {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({ purpose: "whep" }),
        });
    }
  }
  try {
    return await send(csrf);
  } catch (error) {
    if (
      !(error instanceof ApiError) ||
      error.status !== 401 ||
      error.code !== "CSRF_INVALID" ||
      !seat.stamp ||
      !seat.account ||
      !seat.memberId ||
      !seat.current()
    )
      throw error;
  }
  signal.throwIfAborted();
  const bootstrap = await refreshSeat(seat.roomId, seat.stamp, signal);
  signal.throwIfAborted();
  const { snapshot, account, memberId, csrfToken, seatStamp } = bootstrap;
  const host = action.kind === "close" || action.kind === "admin-close";
  if (
    !seat.current() ||
    !account ||
    !snapshot ||
    !csrfToken ||
    seatStamp !== seat.stamp ||
    memberId !== seat.memberId ||
    account.id !== seat.account.id ||
    account.role !== seat.account.role ||
    host !== (account.role === "host") ||
    snapshot.roomId !== seat.roomId ||
    snapshot.status !== "active" ||
    host !== (snapshot.hostMemberId === memberId) ||
    !snapshot.members?.some(
      (m) =>
        m.id === memberId &&
        m.accountId === account.id &&
        m.role === (host ? "host" : "member"),
    )
  )
    throw changed();
  seat.accept(csrfToken);
  if (
    action.kind === "watch" &&
    (snapshot.mode !== "live" || snapshot.revision !== action.revision)
  )
    throw changed();
  return send(csrfToken);
}
