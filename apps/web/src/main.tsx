import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./styles.css";
import {
  lazy,
  StrictMode,
  Suspense,
  type ComponentType,
  useLayoutEffect,
} from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes, useLocation } from "react-router";

import { HomePage } from "./pages/HomePage.js";
import { Brand, FilmLeader, Icon } from "./components/Prism.js";
import { AdminDataBoundary } from "./admin-data.js";
import { SessionLifecycleBoundary } from "./SessionLifecycleBoundary.js";
import { ConfirmationLayer } from "./components/ConfirmAction.js";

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

createRoot(document.querySelector("#root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <AdminDataBoundary />
      <BrowserRouter>
        <ScenePosition />
        <SessionLifecycleBoundary />
        <ConfirmationLayer />
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/join/:inviteToken" element={<HomePage />} />
          <Route path="/admin" element={<AdminPage />} />
          <Route path="/room/:roomId" element={<RoomPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/diagnostics" element={<DiagnosticsPage />} />
        </Routes>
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
