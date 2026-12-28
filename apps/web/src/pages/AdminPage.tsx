import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { EdgeAdminEvent } from "@simplewatch/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import {
  adminQueryKeys,
  adminQueryKeysForEvent,
  purgeAdminQueries,
} from "../admin-data.js";
import {
  api,
  ApiError,
  readWithDeadline,
  openScreenRequest,
  type AccountSession,
  type ActiveRoomSummary,
  type MediaItem,
} from "../api.js";
import { useRoomContinuity } from "../room-continuity.js";
import { requestInSeat } from "./room/seat-request.js";
import { useSession } from "../store.js";
import { logoutAccount } from "../session-lifecycle.js";
import { currentSessionGeneration } from "../session-generation.js";
import { Brand, FilmLeader, Icon, type IconName } from "../components/Prism.js";
import { StudioLight } from "../components/StudioLight.js";
import {
  AdminEdgeView,
  adminViewFromSearch,
  adminViews,
  type AdminView,
  ProgramQueuePanel,
  useCacheReplicas,
} from "./admin/AdminEdgeViews.js";
import { useHostConfirmation } from "./admin/use-host-confirmation.js";
import { studioDepartureLink } from "./admin/studio-transfer.js";
import { useStudioUpload } from "./admin/use-studio-upload.js";
import { useSubtitleUpload } from "./admin/SubtitleUpload.js";
import { FilmSpine, HouseSeats } from "./admin/FilmSpine.js";
import "./admin/studio.css";

const viewIcons: Record<AdminView, IconName> = {
  screening: "monitor",
  "home-library": "home",
  "cloud-library": "cloud",
  transfers: "transfer",
  system: "settings",
};

export function AdminPage() {
  const { account, adminCsrf, setAccount, setRoomCsrf, setMemberId } =
    useSession();
  const [message, setMessage] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const [roomAction, setRoomAction] = useState<"create" | "enter" | null>(null);
  const [dragging, setDragging] = useState(false);
  const [mediaFilter, setMediaFilter] = useState("");
  const [mediaPending, setMediaPending] = useState<string | null>(null);
  const [selectedMedia, setSelectedMedia] = useState<string[]>([]);
  const upload = useStudioUpload();
  const call = useRoomContinuity();
  const uploadProgress = upload.progress;
  const authorizing = uploadProgress?.state === "authorizing";
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const view = adminViewFromSearch(location.search);
  useLayoutEffect(() => {
    if (!call?.roomPath) return;
    const destination = call.roomPath;
    call.beforeReturn.current = () => {
      if (!upload.departing) void navigate(destination, { replace: true });
    };
    return () => {
      call.beforeReturn.current = null;
    };
  }, [call, upload.departing, navigate]);
  const { confirming: hostConfirming, confirmHostAction } =
    useHostConfirmation(view);
  const isAdmin = account?.role === "host" && Boolean(adminCsrf);
  const uploadBusy = upload.uploading || upload.departing;
  const currentView = useRef(location.key);
  useLayoutEffect(() => {
    currentView.current = location.key;
  }, [location.key]);
  const generationAtRender = currentSessionGeneration();
  const notify = (text: string) => {
    if (
      currentView.current === location.key &&
      currentSessionGeneration() === generationAtRender &&
      useSession.getState().account?.id === account?.id
    )
      setMessage(text);
  };
  const subtitle = useSubtitleUpload(location.key, notify);
  const confirming = hostConfirming || subtitle.busy;

  useEffect(() => {
    setDragging(false);
    setMessage("");
    setSelectedMedia([]);
  }, [view]);

  useEffect(() => {
    if (!isAdmin) return;
    const title =
      location.hash === "#program-title" || location.hash === "#media-title"
        ? document.getElementById(location.hash.slice(1))
        : null;
    if (title) {
      title.focus({ preventScroll: true });
      title.scrollIntoView({ block: "start", behavior: "instant" });
    } else {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [isAdmin, location.hash, location.key, view]);

  useEffect(() => {
    if (!message) return;
    const timeout = window.setTimeout(() => setMessage(""), 8000);
    return () => window.clearTimeout(timeout);
  }, [message]);

  useEffect(() => {
    if (account?.role === "viewer") {
      purgeAdminQueries(queryClient);
      void navigate("/", { replace: true });
      return;
    }
    if (account?.role === "host" && adminCsrf) return;
    let active = true;
    const generation = currentSessionGeneration();
    const request = openScreenRequest<AccountSession>("/api/v1/auth/session");
    void request.response
      .then((session) => {
        if (!active || generation !== currentSessionGeneration()) return;
        if (session.account.role !== "host") {
          purgeAdminQueries(queryClient);
          void navigate("/", { replace: true });
          return;
        }
        setAccount(session.account);
        useSession.getState().setAdminCsrf(session.csrfToken);
      })
      .catch(() => {
        if (!active || generation !== currentSessionGeneration()) return;
        purgeAdminQueries(queryClient);
        void navigate("/", { replace: true });
      });
    return () => {
      active = false;
      request.cancel();
    };
  }, [account?.role, adminCsrf, navigate, queryClient, setAccount]);

  useEffect(() => {
    if (!isAdmin) return;
    const source = new EventSource("/api/v1/admin/events");
    let disconnected = false;
    const eventTypes: EdgeAdminEvent["type"][] = [
      "edge.agent.changed",
      "edge.catalog.changed",
      "edge.transfer.changed",
      "edge.cache.changed",
      "program.queue.changed",
      "storage.changed",
    ];
    const listeners = eventTypes.map((type) => {
      const listener = () => {
        for (const queryKey of adminQueryKeysForEvent(type)) {
          void queryClient.invalidateQueries({ queryKey });
        }
      };
      source.addEventListener(type, listener);
      return { type, listener };
    });
    source.onopen = () => {
      if (disconnected) {
        void queryClient.invalidateQueries({ queryKey: adminQueryKeys.root });
      }
      disconnected = false;
    };
    source.onerror = () => {
      disconnected = true;
    };
    return () => {
      for (const { type, listener } of listeners) {
        source.removeEventListener(type, listener);
      }
      source.close();
    };
  }, [isAdmin, queryClient]);

  const media = useQuery({
    queryKey: adminQueryKeys.media,
    queryFn: ({ signal }) => api<MediaItem[]>("/api/v1/media", { signal }),
    enabled: isAdmin && view === "screening",
    refetchInterval: 3000,
  });
  const cache = useCacheReplicas(
    isAdmin && view === "screening" && Boolean(media.data?.length),
  );
  const activeRoom = useQuery({
    queryKey: adminQueryKeys.activeRoom,
    queryFn: ({ signal }) =>
      api<ActiveRoomSummary | null>("/api/v1/admin/active-room", { signal }),
    enabled: isAdmin && view === "screening",
    refetchInterval: 2000,
  });

  useEffect(() => {
    if (!media.data) return;
    const currentIds = new Set(media.data.map((item) => item.id));
    for (const copy of cache.data ?? []) {
      if (copy.mediaId) currentIds.delete(copy.mediaId);
    }
    setSelectedMedia((selected) => selected.filter((id) => currentIds.has(id)));
  }, [media.data, cache.data]);

  async function createRoom() {
    if (!adminCsrf || roomAction || confirming) return;
    setRoomAction("create");
    const generation = currentSessionGeneration();
    try {
      const result = await api<{
        room: { id: string };
        member: { id: string };
        csrfToken: string;
      }>("/api/v1/rooms", {
        method: "POST",
        headers: { "x-csrf-token": adminCsrf },
        body: "{}",
      });
      if (currentSessionGeneration() !== generation) return;
      setRoomCsrf(result.csrfToken);
      setMemberId(result.member.id);
      await queryClient.invalidateQueries({
        queryKey: adminQueryKeys.activeRoom,
      });
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : "无法开启放映室");
    } finally {
      setRoomAction(null);
    }
  }

  async function enterHostRoom() {
    if (!adminCsrf || !activeRoom.data || roomAction || confirming) return;
    if (
      queryClient.getQueryData<ActiveRoomSummary | null>(
        adminQueryKeys.activeRoom,
      )?.id !== activeRoom.data.id
    ) {
      setMessage("放映室已变化，请确认后再进入");
      return;
    }
    const generation = currentSessionGeneration();
    if (call?.roomPath === "/room/" + activeRoom.data.id) {
      call.pickOnReturn.current?.();
      void navigate(call.roomPath, { replace: true });
      return;
    }
    setRoomAction("enter");
    try {
      const result = await api<{
        state: "room";
        roomId: string;
        memberId: string;
      }>("/api/v1/room/takeover", {
        method: "POST",
        body: JSON.stringify({ expectedRoomId: activeRoom.data.id }),
      });
      if (currentSessionGeneration() !== generation) return;
      if (result.state !== "room" || result.roomId !== activeRoom.data.id) {
        setMessage("放映室已变化，请确认后再进入");
        await queryClient.invalidateQueries({
          queryKey: adminQueryKeys.activeRoom,
        });
        return;
      }
      setRoomCsrf(adminCsrf);
      setMemberId(result.memberId);
      void navigate(`/room/${result.roomId}`);
    } catch (error) {
      if (currentSessionGeneration() !== generation) return;
      if (error instanceof ApiError && error.code === "ROOM_CHANGED")
        void queryClient.invalidateQueries({
          queryKey: adminQueryKeys.activeRoom,
        });
      setMessage(
        error instanceof ApiError ? error.message : "无法进入主持房间",
      );
    } finally {
      setRoomAction(null);
    }
  }

  async function forceCloseRoom() {
    if (!adminCsrf || !activeRoom.data || roomAction) return;
    const room = activeRoom.data;
    await confirmHostAction(
      {
        title: "关闭放映室？",
        message: "所有人都会离场，正在播放的节目和通话将立即停止。",
        confirm: "关闭放映室",
        danger: true,
      },
      async (current) => {
        if (
          queryClient.getQueryData<ActiveRoomSummary | null>(
            adminQueryKeys.activeRoom,
          )?.id !== room.id
        ) {
          setMessage("当前放映室已变化，未执行关闭");
          return;
        }
        const matches = () => {
          const latest = queryClient.getQueryData<ActiveRoomSummary | null>(
            adminQueryKeys.activeRoom,
          );
          return (
            current() &&
            latest?.id === room.id &&
            latest.seatStamp === room.seatStamp
          );
        };
        if (!matches()) {
          setMessage("主持席位已变更，请重新确认");
          return;
        }
        let recovered: string | null = null;
        try {
          call?.releaseRoom.current?.(room.id);
          // A new room can replace the one shown while the dialog is open.
          // Scope closure to the confirmed ID, not to whichever room exists now.
          await requestInSeat(
            {
              account,
              roomId: room.id,
              memberId: room.host?.id ?? null,
              stamp: room.seatStamp ?? null,
              current: matches,
              accept(token) {
                recovered = token;
              },
            },
            { kind: "admin-close" },
            adminCsrf,
            AbortSignal.timeout(9000),
          );
          if (!current()) return;
          if (
            queryClient.getQueryData<ActiveRoomSummary | null>(
              adminQueryKeys.activeRoom,
            )?.id === room.id
          ) {
            setMemberId(null);
            queryClient.setQueryData(adminQueryKeys.activeRoom, null);
          }
          setMessage("房间已强制关闭，所有成员凭据均已撤销");
          await queryClient.invalidateQueries({
            queryKey: adminQueryKeys.activeRoom,
          });
        } catch (error) {
          if (!current()) return;
          const stillLive =
            room.mode === "live" || room.live.state !== "offline";
          const caution = stillLive ? " 如在推流，请同时在 OBS 停止直播。" : "";
          if (error instanceof ApiError && error.status < 500) {
            setMessage("未关闭放映室：" + error.message + caution);
          } else {
            // Never repeat a mutation with an unknown result.
            const check = await readWithDeadline<ActiveRoomSummary | null>(
              "/api/v1/admin/active-room",
              3800,
            ).catch(() => undefined);
            if (!current()) return;
            if (check !== undefined && check?.id !== room.id) {
              if (matches()) setMemberId(null);
              setMessage(
                check ? "原放映室已关闭，新房间不受影响" : "已确认放映室关闭",
              );
            } else {
              setMessage(
                (check === undefined
                  ? "网络异常，尚未确认关房。"
                  : "放映室仍在开放，请重试。") + caution,
              );
            }
          }
          void queryClient.invalidateQueries({
            queryKey: adminQueryKeys.activeRoom,
          });
        } finally {
          // Preserve the confirmation guard until its last side effect.
          if (recovered && current()) setRoomCsrf(recovered);
        }
      },
    );
  }

  function uploadFile(file: File) {
    if (uploadBusy) return;
    setMediaFilter("");
    setMessage("");
    void upload.start(file);
  }

  async function rescanMedia(mediaId: string) {
    if (!adminCsrf || mediaPending || confirming) return;
    setMediaPending(mediaId);
    setMessage("");
    const generation = currentSessionGeneration();
    try {
      await api(`/api/v1/admin/media/${mediaId}/rescan`, {
        method: "POST",
        headers: { "x-csrf-token": adminCsrf },
      });
      if (currentSessionGeneration() !== generation) return;
      setMessage("已提交重检，状态将在片库中更新");
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.media });
    } catch (error) {
      notify(error instanceof ApiError ? error.message : "重新检查失败");
    } finally {
      setMediaPending(null);
    }
  }

  async function deleteMedia(ids: string[]) {
    if (!adminCsrf || !ids.length || mediaPending || confirming) return;
    if (!sourceKnown || ids.some((id) => replicaByMedia.has(id))) {
      setMessage("来源不明确或包含家庭缓存，未执行删除。请在云端片库核对。");
      return;
    }
    const items = media.data?.filter((item) => ids.includes(item.id)) ?? [];
    if (items.length !== ids.length) {
      setMessage("片库已更新，请重新选择影片");
      return;
    }
    await confirmHostAction(
      {
        title: ids.length === 1 ? "删除影片？" : `删除 ${ids.length} 条影片？`,
        message: `${items.length === 1 ? "《" + items[0]!.displayName + "》" : "选中的影片"}将移入回收站，24 小时后彻底清理。`,
        confirm: "移入回收站",
        danger: true,
      },
      async (current) => {
        // The ordinary trash route cannot safely handle a family cache.
        // A transfer may have completed while the confirmation was open.
        const checked = await cache.refetch();
        if (!current()) return;
        if (checked.error || !Array.isArray(checked.data)) {
          setMessage("暂时无法核验片源，未执行删除。请重新连接后再试。");
          return;
        }
        if (
          checked.data.some(
            (copy) => copy.mediaId && ids.includes(copy.mediaId),
          )
        ) {
          setMessage(
            "所选影片中包含家庭缓存，未执行删除。请前往云端片库安全回收。",
          );
          return;
        }
        const latest = queryClient.getQueryData<MediaItem[]>(
          adminQueryKeys.media,
        );
        if (
          !items.every((item) =>
            latest?.some(
              (entry) =>
                entry.id === item.id && entry.displayName === item.displayName,
            ),
          )
        ) {
          setMessage("片库已更新，请重新选择影片");
          return;
        }
        const failed: Array<{ id: string; message: string }> = [];
        let deleted = 0;
        for (const id of ids) {
          if (!current()) return;
          try {
            await api<void>(`/api/v1/admin/media/${id}`, {
              method: "DELETE",
              headers: { "x-csrf-token": adminCsrf },
            });
            deleted += 1;
          } catch (error) {
            failed.push({
              id,
              message:
                error instanceof ApiError ? error.message : "删除影片失败",
            });
          }
        }
        if (!current()) return;
        setSelectedMedia((previous) => [
          ...new Set([
            ...previous.filter((id) => !ids.includes(id)),
            ...failed.map((item) => item.id),
          ]),
        ]);
        setMessage(
          failed.length === 0
            ? `${deleted} 条影片已移入回收站，将在 24 小时后彻底清理`
            : `已删除 ${deleted} 条，${failed.length} 条未删除：${failed.map((item) => item.message).join("；")}`,
        );
        await queryClient.invalidateQueries({ queryKey: adminQueryKeys.media });
      },
    );
  }

  async function logout() {
    setLoggingOut(true);
    try {
      await logoutAccount(queryClient);
    } catch (error) {
      setLoggingOut(false);
      setMessage(
        error instanceof Error
          ? `退出尚未完成：${error.message}`
          : "退出尚未完成，请重试",
      );
    }
  }

  if (!isAdmin) {
    return (
      <main className="studio studio-verify">
        <FilmLeader />
        <h1 role="status">正在验证主持人账户…</h1>
        <Link to="/">返回登录</Link>
      </main>
    );
  }

  const room = activeRoom.data;
  const resumingRoom = Boolean(room && call?.roomPath === "/room/" + room.id);
  // The API retains the previous VOD selection while a live source is on air.
  const roomTitle =
    room?.mode === "live"
      ? room.live.sourceType === "tab"
        ? "标签页直播"
        : room.live.sourceType === "obs"
          ? "OBS 直播"
          : "实时直播"
      : room?.content?.title;
  const mediaItems = media.data ?? [];
  const sourceKnown = Array.isArray(cache.data) && !cache.error && !media.error;
  const replicaByMedia = new Map(
    cache.data?.flatMap((item) =>
      item.mediaId ? [[item.mediaId, item] as const] : [],
    ),
  );
  const search = mediaFilter.trim().toLocaleLowerCase();
  const visibleItems = mediaItems.filter((item) =>
    item.displayName.toLocaleLowerCase().includes(search),
  );
  const selectable = visibleItems.filter(
    (item) => sourceKnown && !replicaByMedia.has(item.id),
  );
  const allVisibleSelected =
    selectable.length > 0 &&
    selectable.every((item) => selectedMedia.includes(item.id));
  const toggleSelection = (ids: string[], choosing: boolean) => {
    setSelectedMedia((previous) =>
      choosing
        ? [...new Set([...previous, ...ids])]
        : previous.filter((id) => !ids.includes(id)),
    );
  };
  const filmInput = (
    <input
      aria-label="选择影片"
      type="file"
      accept="video/*,.mp4,.mkv,.mov,.m4v,.webm,.avi,.ts,.mts"
      disabled={uploadBusy}
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void uploadFile(file);
      }}
    />
  );
  const progressPercent = uploadProgress
    ? Math.min(
        100,
        (uploadProgress.uploaded / Math.max(1, uploadProgress.total)) * 100,
      )
    : 0;
  const remainingSeconds =
    uploadProgress && uploadProgress.bytesPerSecond > 0
      ? (uploadProgress.total - uploadProgress.uploaded) /
        uploadProgress.bytesPerSecond
      : null;

  return (
    <main
      className="studio"
      onClickCapture={(event) => {
        if (!upload.uploading && !upload.departing) return;
        const link = studioDepartureLink(
          event,
          upload.departing ? null : (call?.roomPath ?? null),
        );
        if (!link) return;
        event.preventDefault();
        const destination = link.pathname + link.search + link.hash;
        void upload.beforeLeaving("离开控制台", () => navigate(destination));
      }}
    >
      <header className="studio-mast">
        <Link to="/admin" className="studio-home" aria-label="SimpleWatch 首页">
          <Brand />
        </Link>
        <nav
          className="studio-tabs glass"
          aria-label="管理控制台分区"
          data-view={view}
        >
          <i className="studio-tab-indicator" aria-hidden="true" />
          {adminViews.map((item) => (
            <Link
              key={item.id}
              to={item.id === "screening" ? "/admin" : `/admin?view=${item.id}`}
              aria-current={view === item.id ? "page" : undefined}
            >
              <Icon name={viewIcons[item.id]} size={19} />
              <span>{item.label}</span>
            </Link>
          ))}
        </nav>
        <div className="studio-account">
          <span className="studio-avatar" aria-hidden="true">
            {account.username.slice(0, 1)}
          </span>
          <span className="studio-username">{account.username}</span>
          <button
            type="button"
            className="icon-button"
            disabled={
              upload.departing || uploadProgress?.state === "cancelling"
            }
            onClick={() => void upload.beforeLeaving("退出账户", logout)}
            aria-busy={loggingOut}
            aria-label="退出账户"
            title="退出账户"
          >
            <Icon name={loggingOut ? "refresh" : "logout"} size={20} />
          </button>
        </div>
      </header>

      {view !== "screening" && uploadProgress && (
        <div className="studio-upload-state">
          <Link className="studio-inline-link" to="/admin#media-title">
            <Icon name="upload" size={18} />
            {authorizing
              ? "正在准备上传"
              : uploadProgress.state === "uploading"
                ? `正在上传 · ${progressPercent.toFixed(1)}%`
                : uploadProgress.state === "cancelling"
                  ? "正在停止上传"
                  : uploadProgress.state === "processing"
                    ? "上传完成"
                    : uploadProgress.state === "cancelled"
                      ? "已停止上传"
                      : "上传失败"}
            <Icon name="chevron-right" size={17} />
          </Link>
          <div className="studio-upload-head">
            <strong>{uploadProgress.filename}</strong>
            {!upload.uploading && (
              <button
                type="button"
                className="icon-button"
                aria-label="收起上传信息"
                onClick={upload.dismiss}
              >
                <Icon name="x" size={18} />
              </button>
            )}
          </div>
          {upload.uploading && (
            <progress
              max={100}
              value={progressPercent}
              aria-label="影片上传进度"
            />
          )}
        </div>
      )}

      <div className="studio-view" key={view}>
        {view !== "screening" ? (
          <AdminEdgeView view={view} setMessage={notify} />
        ) : (
          <>
            <section
              className="studio-screen"
              aria-labelledby="projection-title"
            >
              <StudioLight mode={room?.mode ?? "closed"} />
              <div className="studio-screen-copy">
                <div className="studio-room-state">
                  <span
                    className="studio-dot"
                    data-on={Boolean(room) && !activeRoom.error}
                  />
                  <span>
                    {activeRoom.error
                      ? "连接异常"
                      : activeRoom.isLoading
                        ? "正在连接"
                        : room
                          ? modeLabel(room.mode)
                          : "尚未开场"}
                  </span>
                  {room && !activeRoom.error && (
                    <span className="studio-source-state">
                      <Icon name="radio" size={17} />
                      {liveLabel(room.live.state)}
                    </span>
                  )}
                </div>
                {room ? (
                  <>
                    <h1 id="projection-title" className="sr-only">
                      放映控制
                    </h1>
                    <h2 className="studio-room-title" title={roomTitle}>
                      {roomTitle ?? "放映室已开放"}
                    </h2>
                    <div className="studio-room-summary">
                      <span>主持人 {room.host?.nickname ?? "—"}</span>
                      <span>
                        <Icon name="users" size={17} />
                        {room.onlineCount} 人在线
                      </span>
                      {!activeRoom.error &&
                        room.mode === "live" &&
                        room.live.state === "online" &&
                        room.live.sourceBitrateMbps != null && (
                          <span>
                            <Icon name="activity" size={17} />
                            {room.live.sourceBitrateMbps.toFixed(1)} Mbps
                          </span>
                        )}
                    </div>
                  </>
                ) : (
                  <h1 className="studio-room-title" id="projection-title">
                    放映控制
                  </h1>
                )}
                {activeRoom.error && (
                  <p className="studio-screen-error" role="alert">
                    未能刷新房间状态，请检查连接。
                  </p>
                )}
                <div className="studio-room-actions">
                  {room ? (
                    <>
                      <button
                        type="button"
                        className="button-primary"
                        disabled={
                          Boolean(roomAction) ||
                          confirming ||
                          upload.departing ||
                          uploadProgress?.state === "cancelling" ||
                          !!activeRoom.error
                        }
                        onClick={() =>
                          resumingRoom
                            ? void enterHostRoom()
                            : void upload.beforeLeaving(
                                "进入房间",
                                enterHostRoom,
                              )
                        }
                      >
                        <Icon name={resumingRoom ? "film" : "play"} size={19} />
                        {roomAction === "enter"
                          ? "正在进入…"
                          : resumingRoom
                            ? "回房选片"
                            : "进入主持房间"}
                      </button>
                      <button
                        type="button"
                        className="studio-close-room"
                        disabled={
                          Boolean(roomAction) ||
                          confirming ||
                          !!activeRoom.error
                        }
                        onClick={() => void forceCloseRoom()}
                      >
                        强制关闭房间
                      </button>
                    </>
                  ) : (
                    !activeRoom.error &&
                    !activeRoom.isLoading && (
                      <button
                        type="button"
                        className="button-primary"
                        disabled={Boolean(roomAction) || confirming}
                        onClick={() => void createRoom()}
                      >
                        <Icon name="play" size={19} />
                        {roomAction === "create" ? "正在开启…" : "开启放映室"}
                      </button>
                    )
                  )}
                  {activeRoom.error && (
                    <button
                      type="button"
                      onClick={() => void activeRoom.refetch()}
                    >
                      <Icon name="refresh" size={18} />
                      重试
                    </button>
                  )}
                </div>
              </div>
              {!activeRoom.isLoading && !activeRoom.error && (
                <HouseSeats
                  count={room?.memberCount ?? 0}
                  maximum={room?.maxMembers ?? 5}
                />
              )}
            </section>

            <div className="studio-shelves">
              <section
                className={`studio-media${dragging ? " is-dragging" : ""}`}
                aria-labelledby="media-title"
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes("Files")) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = uploadBusy ? "none" : "copy";
                  if (!uploadBusy) setDragging(true);
                }}
                onDragLeave={(event) => {
                  if (
                    !event.currentTarget.contains(
                      event.relatedTarget as Node | null,
                    )
                  )
                    setDragging(false);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  if (uploadBusy) return;
                  const files = event.dataTransfer.files;
                  const file = files[0];
                  if (files.length !== 1 || !file) {
                    setMessage("请一次选择一部影片");
                    return;
                  }
                  if (
                    !file.type.startsWith("video/") &&
                    !/\.(mp4|mkv|mov|m4v|webm|avi|ts|mts)$/i.test(file.name)
                  ) {
                    setMessage("请选择视频文件");
                    return;
                  }
                  void uploadFile(file);
                }}
              >
                <div className="studio-heading">
                  <h2 id="media-title" tabIndex={-1}>
                    放映片库
                  </h2>
                  {media.data && (
                    <span className="studio-count">{mediaItems.length}</span>
                  )}
                  {mediaItems.length > 0 && (
                    <Link
                      to="/admin#program-title"
                      className="studio-inline-link studio-mobile-jump"
                    >
                      <Icon name="list" size={18} />
                      节目单
                    </Link>
                  )}
                  <div className="studio-heading-tools">
                    {mediaItems.length > 0 && (
                      <label className="studio-library-search">
                        <Icon name="search" size={17} />
                        <input
                          type="search"
                          value={mediaFilter}
                          placeholder="搜索影片"
                          aria-label="搜索放映片库"
                          onChange={(event) => {
                            setSelectedMedia([]);
                            setMediaFilter(event.target.value);
                          }}
                        />
                      </label>
                    )}
                    {mediaItems.length > 0 && (
                      <label
                        className="studio-file studio-add-file"
                        aria-disabled={uploadBusy}
                      >
                        {filmInput}
                        <Icon name="upload" size={18} />
                        {authorizing ? "准备中…" : "上传影片"}
                      </label>
                    )}
                  </div>
                </div>

                {uploadProgress && (
                  <div
                    className="studio-upload-state"
                    data-state={uploadProgress.state}
                  >
                    <div className="studio-upload-head">
                      <Icon
                        name={
                          uploadProgress.state === "failed" ? "alert" : "upload"
                        }
                        size={19}
                      />
                      <strong>{uploadProgress.filename}</strong>
                      <b>{progressPercent.toFixed(1)}%</b>
                      {!upload.uploading && (
                        <button
                          type="button"
                          className="icon-button"
                          title="收起上传信息"
                          aria-label="收起上传信息"
                          onClick={upload.dismiss}
                        >
                          <Icon name="x" size={18} />
                        </button>
                      )}
                    </div>
                    <progress
                      max={100}
                      value={progressPercent}
                      aria-label="影片上传进度"
                    />
                    {upload.uploading && (
                      <div className="studio-upload-meta">
                        <span>
                          {formatBytes(uploadProgress.uploaded)} /{" "}
                          {formatBytes(uploadProgress.total)}
                        </span>
                        <span>
                          {authorizing
                            ? "正在准备上传…"
                            : formatSpeed(uploadProgress.bytesPerSecond)}
                        </span>
                        <span>
                          {remainingSeconds === null
                            ? "预估中"
                            : `约 ${formatEta(remainingSeconds)}`}
                        </span>
                        <button
                          type="button"
                          className="studio-danger-action"
                          disabled={uploadProgress.state === "cancelling"}
                          onClick={() => void upload.stop()}
                        >
                          终止本条上传
                        </button>
                      </div>
                    )}
                    {uploadProgress.message && (
                      <p role="status">{uploadProgress.message}</p>
                    )}
                  </div>
                )}

                {media.isLoading && (
                  <p className="studio-skeleton" role="status">
                    <span className="sr-only">正在读取片库…</span>
                    <i aria-hidden="true" />
                    <i aria-hidden="true" />
                    <i aria-hidden="true" />
                  </p>
                )}
                {media.error && (
                  <p className="studio-notice" role="alert">
                    片库暂时不可用。
                    <button type="button" onClick={() => void media.refetch()}>
                      重新加载
                    </button>
                  </p>
                )}
                {mediaItems.length === 0 &&
                  !media.isLoading &&
                  !media.error && (
                    <label
                      className="studio-file studio-drop"
                      aria-disabled={uploadBusy}
                    >
                      {filmInput}
                      <span className="studio-empty-icon">
                        <Icon name="upload" size={28} />
                      </span>
                      <strong>{authorizing ? "正在准备…" : "选择影片"}</strong>
                      <span>拖入视频，或点此从设备上传</span>
                      <span className="studio-formats">
                        MP4 · MKV · MOV 等，保留原始编码
                      </span>
                    </label>
                  )}
                {!!mediaItems.length && !!cache.error && (
                  <p className="studio-notice" role="alert">
                    无法核实影片来源，暂不提供删除。
                    <button
                      type="button"
                      disabled={cache.isFetching}
                      onClick={() => void cache.refetch()}
                    >
                      重新核验
                    </button>
                  </p>
                )}
                {selectedMedia.length > 0 && (
                  <div className="studio-bulk glass">
                    <label>
                      <input
                        type="checkbox"
                        aria-label="选择当前可见的全部常驻影片"
                        checked={allVisibleSelected}
                        disabled={!selectable.length || confirming}
                        onChange={(event) =>
                          toggleSelection(
                            selectable.map((item) => item.id),
                            event.target.checked,
                          )
                        }
                      />
                      <span>{allVisibleSelected ? "已全选" : "全选常驻"}</span>
                    </label>
                    <button
                      type="button"
                      className="studio-danger-action"
                      disabled={!!mediaPending || confirming || !sourceKnown}
                      onClick={() => void deleteMedia(selectedMedia)}
                    >
                      删除选中（{selectedMedia.length}）
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      title="取消选择"
                      aria-label="取消选择"
                      onClick={() => setSelectedMedia([])}
                    >
                      <Icon name="x" size={18} />
                    </button>
                  </div>
                )}
                {!!mediaItems.length && !visibleItems.length && (
                  <p className="studio-notice">
                    没有匹配的影片。
                    <button type="button" onClick={() => setMediaFilter("")}>
                      清空搜索
                    </button>
                  </p>
                )}
                {visibleItems.length > 0 && (
                  <div className="studio-media-list">
                    {visibleItems.map((item) => {
                      const replica = replicaByMedia.get(item.id);
                      const canTrash = sourceKnown && !replica;
                      const replicaLink = replica
                        ? `/admin?view=cloud-library#replica-${replica.id}`
                        : null;
                      return (
                        <article
                          key={item.id}
                          className="media-row"
                          aria-busy={mediaPending === item.id}
                          data-selected={selectedMedia.includes(item.id)}
                        >
                          {canTrash ? (
                            <label
                              className="studio-pick-film"
                              title={`选择 ${item.displayName}`}
                            >
                              <FilmSpine identity={item.id} />
                              <input
                                type="checkbox"
                                id={`media-select-${item.id}`}
                                aria-label={`选择 ${item.displayName}`}
                                checked={selectedMedia.includes(item.id)}
                                disabled={confirming}
                                onChange={(event) =>
                                  toggleSelection(
                                    [item.id],
                                    event.target.checked,
                                  )
                                }
                              />
                            </label>
                          ) : (
                            <span className="studio-pick-film studio-pick-readonly">
                              <FilmSpine identity={item.id} />
                            </span>
                          )}
                          <div className="studio-media-copy">
                            <h3 title={item.displayName}>
                              {canTrash ? (
                                <label htmlFor={`media-select-${item.id}`}>
                                  {item.displayName}
                                </label>
                              ) : (
                                item.displayName
                              )}
                            </h3>
                            <p>
                              {replica && (
                                <span className="studio-cache-label">
                                  家庭缓存
                                </span>
                              )}
                              <span>
                                {item.durationMs
                                  ? formatDuration(item.durationMs)
                                  : "暂无时长"}
                              </span>
                              <span>{formatBytes(item.bytes)}</span>
                              <span>{codecLabel(item)}</span>
                            </p>
                            {!!item.compatibilityReasons.length && (
                              <p className="studio-reason">
                                {item.compatibilityReasons.join("；")}
                              </p>
                            )}
                          </div>
                          <span
                            className="studio-state"
                            data-state={item.state}
                          >
                            {stateLabel(item.state)}
                          </span>
                          <div className="studio-row-actions">
                            {item.state === "incompatible" && (
                              <button
                                type="button"
                                className="icon-button"
                                title="按新规则重检"
                                aria-label={`为 ${item.displayName} 按新规则重检`}
                                disabled={Boolean(mediaPending) || confirming}
                                onClick={() => void rescanMedia(item.id)}
                              >
                                <Icon name="refresh" size={19} />
                              </button>
                            )}
                            {item.state === "published" && (
                              <label
                                className="studio-file studio-subtitles"
                                title={
                                  "添加 WebVTT 字幕" +
                                  (item.subtitles?.length
                                    ? ` · 已有 ${item.subtitles.length} 条`
                                    : "")
                                }
                                aria-disabled={
                                  Boolean(mediaPending) || hostConfirming
                                }
                              >
                                <input
                                  key={`${location.key}:${generationAtRender}:${account?.id}`}
                                  aria-label={`为 ${item.displayName} 添加字幕`}
                                  type="file"
                                  accept=".vtt,text/vtt"
                                  disabled={
                                    Boolean(mediaPending) || hostConfirming
                                  }
                                  onChange={(event) => {
                                    const file = event.target.files?.[0];
                                    event.currentTarget.value = "";
                                    if (
                                      file &&
                                      !mediaPending &&
                                      !confirming &&
                                      generationAtRender ===
                                        currentSessionGeneration() &&
                                      useSession.getState().adminCsrf ===
                                        adminCsrf
                                    )
                                      subtitle.open(item, file);
                                  }}
                                />
                                <Icon name="subtitles" size={20} />
                              </label>
                            )}
                            {replicaLink ? (
                              <Link
                                className="icon-button studio-cache-link"
                                to={replicaLink}
                                title="在云端片库管理缓存"
                                aria-label={`管理 ${item.displayName} 的家庭缓存`}
                              >
                                <Icon name="cloud" size={19} />
                              </Link>
                            ) : (
                              <button
                                type="button"
                                className="studio-trash icon-button"
                                title={
                                  sourceKnown ? "移入回收站" : "来源待核实"
                                }
                                aria-label={`删除 ${item.displayName}`}
                                disabled={
                                  !canTrash ||
                                  Boolean(mediaPending) ||
                                  confirming
                                }
                                onClick={() => void deleteMedia([item.id])}
                              >
                                <Icon name="trash" size={18} />
                              </button>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
              <ProgramQueuePanel setMessage={notify} />
            </div>
          </>
        )}
      </div>
      {subtitle.dialog}
      {loggingOut ? (
        <output className="studio-toast glass" role="status">
          正在退出账户…
        </output>
      ) : (
        message && (
          <output className="studio-toast glass" aria-live="polite">
            <span>{message}</span>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭提醒"
              onClick={() => setMessage("")}
            >
              <Icon name="x" size={17} />
            </button>
          </output>
        )
      )}
    </main>
  );
}

function formatBytes(bytes: number) {
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
function formatSpeed(bytesPerSecond: number) {
  return bytesPerSecond > 0 ? `${formatBytes(bytesPerSecond)}/s` : "测速中";
}
function formatEta(seconds: number) {
  if (seconds < 60) return `${Math.ceil(seconds)} 秒`;
  return `${Math.ceil(seconds / 60)} 分钟`;
}
function formatDuration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
function codecLabel(item: MediaItem) {
  if (item.video.codec === "hevc") return "H.265 · 终端相关";
  if (item.video.codec === "h264")
    return item.state === "incompatible" || item.state === "failed"
      ? "H.264"
      : "H.264 · 广泛兼容";
  return "编码待识别";
}
function stateLabel(state: MediaItem["state"]) {
  return (
    {
      scanning: "检片中",
      compatible: "兼容",
      published: "可放映",
      incompatible: "不兼容",
      failed: "失败",
    } as const
  )[state];
}
function modeLabel(mode: ActiveRoomSummary["mode"]) {
  return ({ idle: "等待节目", vod: "片库点播", live: "实时放映" } as const)[
    mode
  ];
}
function liveLabel(state: ActiveRoomSummary["live"]["state"]) {
  return (
    { online: "推流在线", offline: "未推流", unknown: "状态未知" } as const
  )[state];
}
