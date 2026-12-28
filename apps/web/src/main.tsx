import "./capture-guard.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./styles.css";
import {
  lazy,
  StrictMode,
  Suspense,
  type ComponentType,
  useCallback,
  useLayoutEffect,
  useState,
  useRef,
} from "react";
import { createRoot } from "react-dom/client";
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
} from "react-router";

import {
  RoomContinuityContext,
  type RoomContinuity,
} from "./room-continuity.js";
import { useSession } from "./store.js";
import { HomePage } from "./pages/HomePage.js";
import { Brand, FilmLeader, Icon } from "./components/Prism.js";
import { AdminDataBoundary } from "./admin-data.js";
import { SessionLifecycleBoundary } from "./SessionLifecycleBoundary.js";
import { ConfirmationLayer } from "./components/ConfirmAction.js";
import { setStudioTransferSurface } from "./pages/admin/studio-transfer.js";

function UnavailablePage() {
  return (
    <main className="scene-load">
      <Brand />
      <h1>暂时无法加载页面</h1>
      <button
        type="button"
        className="button-primary"
        onClick={() => window.location.reload()}
      >
        <Icon name="refresh" size={18} />
        重新加载
      </button>
      <a href="/">返回门厅</a>
    </main>
  );
}

// Keep a stable boundary per screen. In particular, waiting for a settings
// chunk must not keep an old room (and its microphone) active behind it.
function screen(load: () => Promise<ComponentType>) {
  const Page = lazy<ComponentType>(() =>
    load().then(
      (component) => ({ default: component }),
      () => ({ default: UnavailablePage }),
    ),
  );
  return function Screen() {
    return (
      <Suspense
        fallback={
          <main className="scene-load" role="status">
            <FilmLeader />
            <span>正在加载…</span>
          </main>
        }
      >
        <Page />
      </Suspense>
    );
  };
}
const AdminPage = screen(
  async () => (await import("./pages/AdminPage.js")).AdminPage,
);
const RoomPage = screen(
  async () => (await import("./pages/RoomPage.js")).RoomPage,
);
const DiagnosticsPage = screen(
  async () => (await import("./pages/DiagnosticsPage.js")).DiagnosticsPage,
);
const SettingsPage = screen(
  async () => (await import("./pages/SettingsPage.js")).SettingsPage,
);

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 3000 } },
});

// A new surface starts at the top, even if its module is already cached.
// Studio owns its own anchored scroll targets and workspace changes.
function ScenePosition() {
  const { pathname, hash } = useLocation();
  useLayoutEffect(() => {
    if (!hash && pathname !== "/admin") {
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    }
  }, [pathname, hash]);
  return null;
}

function Screens() {
  const location = useLocation();
  const signedOut = useSession((state) => state.signedOut);
  const logoutRevision = useSession((state) => state.logoutRevision);
  const accountId = useSession((state) => state.account?.id);
  const isHost = useSession((state) => state.account?.role === "host");
  const memberId = useSession((state) => state.memberId);
  const [pinned, pin] = useState<{
    location: typeof location;
    accountId: string;
    memberId: string;
  } | null>(null);
  const beforeReturn = useRef<(() => void) | null>(null);
  const pickOnReturn = useRef<RoomContinuity["pickOnReturn"]["current"]>(null);
  const releaseRoom = useRef<RoomContinuity["releaseRoom"]["current"]>(null);
  const entry = useRef<RoomContinuity["entry"]["current"]>(null);
  const mixer = useRef<RoomContinuity["mixer"]["current"]>(null);
  const detachForCheck =
    useRef<RoomContinuity["detachForCheck"]["current"]>(null);
  const toolPage = ["/settings", "/diagnostics", "/admin"].includes(
    location.pathname.replace(/\/$/, "").toLowerCase(),
  );
  // Only an already mounted room belonging to this exact Host can keep
  // sending its file. Never start or restore an upload by visiting a URL.
  const sameSeat =
    !!pinned && pinned.accountId === accountId && pinned.memberId === memberId;
  const away = sameSeat && toolPage;
  const transferPage = useRef<string | null>(null);
  useLayoutEffect(() => {
    const route = JSON.stringify([location.key, accountId, memberId]);
    // Releasing local playback before the close acknowledgement must not
    // kill an independent upload. Valid only for this single history entry.
    const keep =
      isHost &&
      (/^\/admin\/?$/i.test(location.pathname) ||
        (sameSeat &&
          (toolPage || pinned.location.pathname === location.pathname)) ||
        transferPage.current === route);
    transferPage.current = keep ? route : null;
    setStudioTransferSurface(keep);
  }, [
    sameSeat,
    toolPage,
    isHost,
    pinned,
    location.key,
    location.pathname,
    accountId,
    memberId,
  ]);
  useLayoutEffect(() => {
    if (
      pinned &&
      !away &&
      (pinned.location.pathname !== location.pathname ||
        pinned.accountId !== accountId ||
        pinned.memberId !== memberId)
    )
      pin((current) => (current === pinned ? null : current));
  }, [pinned, away, location.pathname, accountId, memberId]);
  const retain = useCallback(() => {
    if (accountId && memberId && location.pathname.startsWith("/room/"))
      pin((current) =>
        current?.location.key === location.key &&
        current.accountId === accountId &&
        current.memberId === memberId
          ? current
          : { location, accountId, memberId },
      );
  }, [accountId, memberId, location]);
  // A confirmed logout wins over a pinned room, late route transitions and
  // history navigation. Mount a fresh form, without another session restore.
  if (
    signedOut &&
    (location.pathname !== "/" || location.search || location.hash) &&
    !(location.pathname === "/diagnostics" && location.state === "login-help")
  )
    return <Navigate to="/" replace />;
  const tools = (
    <>
      <Route path="/admin" element={<AdminPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/diagnostics" element={<DiagnosticsPage />} />
    </>
  );
  return (
    <RoomContinuityContext.Provider
      value={{
        away,
        roomPath: away ? pinned.location.pathname : null,
        retain,
        drop: () => pin(null),
        beforeReturn,
        pickOnReturn,
        releaseRoom,
        detachForCheck,
        entry,
        mixer,
      }}
    >
      {(!toolPage || away) && (
        <Routes location={away ? pinned.location : location}>
          <Route path="/" element={<HomePage key={logoutRevision} />} />
          <Route path="/join/:inviteToken" element={<HomePage />} />
          <Route path="/room/:roomId" element={<RoomPage />} />
        </Routes>
      )}
      {toolPage && <Routes>{tools}</Routes>}
    </RoomContinuityContext.Provider>
  );
}

createRoot(document.querySelector("#root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <AdminDataBoundary />
      <BrowserRouter>
        <ScenePosition />
        <SessionLifecycleBoundary />
        <ConfirmationLayer />
        <Screens />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener(
    "load",
    () =>
      void navigator.serviceWorker
        .register("/sw.js", { updateViaCache: "none" })
        .then((registration) => registration.update())
        .catch(() => {
          // Installation is optional; online playback must still work when the
          // browser disables service workers or rejects their registration.
        }),
  );
}
