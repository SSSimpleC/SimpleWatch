import { useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "react-router";
import { CinemaLight, type LightTone } from "../components/CinemaLight.js";
import { Brand, Icon } from "../components/Prism.js";
import "./admission.css";

import {
  api,
  ApiError,
  openScreenRequest,
  type AccountDestination,
  type AccountSession,
} from "../api.js";
import { purgeAdminQueries } from "../admin-data.js";
import { setChannelIntent } from "../channel-access.js";
import { useSession } from "../store.js";
import {
  logoutAccount,
  logoutInFlight,
  newLogin,
  retryLogout,
} from "../session-lifecycle.js";
import {
  currentSessionGeneration,
  invalidateSessionOperations,
} from "../session-generation.js";

export function HomePage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const {
    account,
    setAccount,
    setAdminCsrf,
    setMemberId,
    clear,
    logoutUnconfirmed,
  } = useSession();
  const [destination, setDestination] = useState<AccountDestination | null>(
    null,
  );
  const [checking, setChecking] = useState(
    () => !useSession.getState().signedOut,
  );
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [takingOver, setTakingOver] = useState(false);
  const [message, setMessage] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [invalidCredentials, setInvalidCredentials] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [lobbyState, setLobbyState] = useState<
    "listening" | "reconnecting" | "closed"
  >("listening");
  const [helpOpen, setHelpOpen] = useState(false);
  const [tone, setTone] = useState<LightTone>("tide");
  const [paused, setPaused] = useState(false);
  const sourceRef = useRef<EventSource | null>(null);
  const mountedRef = useRef(true);
  const takeoverOperationRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      takeoverOperationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    takeoverOperationRef.current += 1;
    setTakingOver(false);
    setShowPassword(false);
    setCapsLock(false);
  }, [account?.id]);

  useEffect(() => {
    if (!showPassword) return;
    const hide = () => {
      if (document.hidden) setShowPassword(false);
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [showPassword]);

  function acceptSession(session: AccountSession) {
    if (session.account.role !== "host") purgeAdminQueries(queryClient);
    setAccount(session.account);
    setAdminCsrf(session.csrfToken);
    setDestination(session.destination);
    routeDestination(session.destination);
  }

  function routeDestination(next: AccountDestination) {
    if (next.state === "admin") {
      void navigate("/admin", { replace: true });
      return;
    }
    if (next.state === "room") {
      setMemberId(next.memberId);
      void navigate(`/room/${next.roomId}`, { replace: true });
    }
  }

  useEffect(() => {
    if (useSession.getState().signedOut) {
      document.getElementById("sw-account")?.focus({ preventScroll: true });
      return;
    }
    let active = true;
    const generation = currentSessionGeneration();
    const request = openScreenRequest<AccountSession>("/api/v1/auth/session");
    void request.response
      .then((session) => {
        if (!active || generation !== currentSessionGeneration()) return;
        if (session) acceptSession(session);
        else clear();
      })
      .catch((error: unknown) => {
        if (!active || generation !== currentSessionGeneration()) return;
        if (error instanceof ApiError && error.status === 401) clear();
        else setConnectionFailed(true);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
      request.cancel();
    };
  }, [connectionAttempt]);

  useEffect(() => {
    sourceRef.current?.close();
    sourceRef.current = null;
    if (!account || destination?.state !== "waiting" || submitting || checking)
      return;
    const source = new EventSource("/api/v1/lobby/events", {
      withCredentials: true,
    });
    sourceRef.current = source;
    const generation = currentSessionGeneration();
    let open = true;
    const valid = () =>
      open &&
      sourceRef.current === source &&
      generation === currentSessionGeneration() &&
      useSession.getState().account?.id === account.id;
    source.onopen = () => {
      if (valid()) setLobbyState("listening");
    };
    const disconnect = () => {
      open = false;
      source.close();
      setLobbyState("closed");
    };
    source.onerror = () => {
      if (!valid()) return;
      if (source.readyState === EventSource.CLOSED) disconnect();
      else setLobbyState("reconnecting");
    };
    // Only a waiting viewer needs to parse these events. Keep the schemas
    // out of the login path and reject late updates after a session change.
    let messageSequence = 0;
    source.addEventListener("room-state", (event) => {
      if (!valid()) return;
      const current = ++messageSequence;
      void import("@simplewatch/contracts")
        .then(({ accountRoomEntrySchema }) => {
          if (!valid() || current !== messageSequence) return;
          const next = accountRoomEntrySchema.parse(
            JSON.parse((event as MessageEvent<string>).data),
          );
          if (next.state === "admin") return disconnect();
          setLobbyState("listening");
          setDestination(next);
          routeDestination(next);
        })
        .catch(() => {
          if (valid() && current === messageSequence) disconnect();
        });
    });
    source.addEventListener("session-expired", () => {
      if (!valid()) return;
      open = false;
      source.close();
      clear();
      setDestination(null);
      setMessage("登录已过期，请重新验证账户");
    });
    return () => {
      open = false;
      source.close();
    };
  }, [account?.id, destination?.state, submitting, checking]);

  function reconnect() {
    sourceRef.current?.close();
    sourceRef.current = null;
    setMessage("");
    setDestination(null);
    setLobbyState("listening");
    setConnectionFailed(false);
    setChecking(true);
    setConnectionAttempt((value) => value + 1);
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const form = event.currentTarget;
    setShowPassword(false);
    setInvalidCredentials(false);
    setCapsLock(false);
    setLobbyState("listening");
    setSubmitting(true);
    setMessage("");
    const data = new FormData(form);
    // The old response clears an HttpOnly cookie. Never let it arrive
    // after the next login has issued a replacement.
    const pending = logoutInFlight();
    if (pending) await pending.catch(() => undefined);
    if (!mountedRef.current) return;
    const generation = invalidateSessionOperations();
    try {
      const session = await api<AccountSession>("/api/v1/auth/login", {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          username: data.get("username"),
          password: data.get("password"),
        }),
      });
      form.reset();
      if (generation === currentSessionGeneration() && mountedRef.current) {
        newLogin();
        setChannelIntent(session.account.id, null);
        acceptSession(session);
      }
    } catch (error) {
      if (generation === currentSessionGeneration() && mountedRef.current) {
        setInvalidCredentials(
          error instanceof ApiError && error.status === 401,
        );
        setMessage(
          error instanceof ApiError && error.status < 500
            ? error.message
            : "暂时无法连接放映室，请稍后重试。",
        );
      }
    } finally {
      setSubmitting(false);
      setChecking(false);
    }
  }

  async function takeover() {
    if (takingOver || submitting || destination?.state !== "taken-over") return;
    const accountId = useSession.getState().account?.id;
    if (!accountId) return;
    const generation = currentSessionGeneration();
    const operation = ++takeoverOperationRef.current;
    const current = () =>
      mountedRef.current &&
      operation === takeoverOperationRef.current &&
      generation === currentSessionGeneration() &&
      useSession.getState().account?.id === accountId;
    setTakingOver(true);
    setMessage("");
    try {
      const next = await api<AccountDestination>("/api/v1/room/takeover", {
        method: "POST",
        body: JSON.stringify({ expectedRoomId: destination.roomId }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!current()) return;
      if (next.state === "room" && next.roomId !== destination.roomId) {
        setMessage("放映室已变化，请刷新后重新确认席位");
        return;
      }
      setDestination(next);
      routeDestination(next);
    } catch (error) {
      if (current())
        setMessage(error instanceof ApiError ? error.message : "接管席位失败");
    } finally {
      if (current()) setTakingOver(false);
    }
  }

  function logout() {
    if (submitting) return;
    // An in-flight takeover may finish server-side, but must not navigate away
    // while the user's subsequent logout is being completed.
    takeoverOperationRef.current += 1;
    sourceRef.current?.close();
    sourceRef.current = null;
    void logoutAccount(queryClient);
  }

  const waitingCopy = destination ? waitingText(destination) : null;
  const waiting = !!(account && destination && waitingCopy);
  const queued =
    destination?.state === "waiting" && destination.reason === "room-full";
  const listening =
    destination?.state === "waiting" &&
    (destination.reason === "no-room" || queued);
  return (
    <main className="entry" data-tone={tone}>
      <CinemaLight paused={paused || helpOpen} tone={tone} />
      <header className="entry-top">
        <Brand />
        <button
          className="entry-help"
          type="button"
          aria-haspopup="dialog"
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setShowPassword(false);
            setHelpOpen(true);
          }}
        >
          <Icon name="help" size={19} />
          <span>帮助</span>
        </button>
      </header>
      <div className="entry-stage">
        {checking ? (
          <section className="entry-loading" role="status">
            <ReelPulse />
            <span>正在连接放映室…</span>
          </section>
        ) : connectionFailed ? (
          <section className="entry-form entry-lobby" role="alert">
            <h1>暂时无法连接</h1>
            <p>请检查网络，或查看连接诊断。</p>
            <button
              type="button"
              className="button-primary entry-submit"
              onClick={reconnect}
            >
              <Icon name="refresh" size={19} />
              重新连接
            </button>
            <div className="entry-lobby-actions">
              <Link to="/diagnostics">
                <Icon name="activity" size={19} />
                连接诊断
              </Link>
            </div>
          </section>
        ) : waiting ? (
          <section
            className="entry-form entry-lobby"
            aria-live="polite"
            aria-atomic="true"
          >
            <div className="entry-account">
              <span>{account.username.slice(0, 1).toUpperCase()}</span>
              {account.username}
            </div>
            <h1>{waitingCopy.title}</h1>
            <p>
              {destination.state === "waiting" && lobbyState === "closed"
                ? "放映状态暂不可用，请重新连接。"
                : waitingCopy.body}
            </p>
            {destination.state === "waiting" && lobbyState === "closed" && (
              <button
                type="button"
                className="button-primary entry-submit"
                disabled={submitting}
                onClick={reconnect}
              >
                <Icon name="refresh" size={19} />
                重新连接
              </button>
            )}
            {listening && lobbyState !== "closed" && (
              <div
                className="entry-queue"
                data-offline={lobbyState === "reconnecting" || undefined}
              >
                {lobbyState === "reconnecting" ? (
                  <Icon name="refresh" size={19} />
                ) : (
                  <ReelPulse />
                )}
                <span>
                  {lobbyState === "reconnecting"
                    ? "连接中断，正在重连…"
                    : queued && destination.position
                      ? `观影排位 ${destination.position}`
                      : "等待开场"}
                </span>
              </div>
            )}
            {destination.state === "taken-over" && (
              <button
                type="button"
                className="button-primary entry-submit"
                disabled={takingOver || submitting}
                onClick={() => void takeover()}
              >
                {takingOver ? "正在接管…" : "在本设备接管席位"}{" "}
                <Icon name="arrow-right" size={21} />
              </button>
            )}
            <div className="entry-lobby-actions">
              <Link to="/settings">
                <Icon name="headphones" size={18} />
                声音与设备
              </Link>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void logout()}
              >
                <Icon name="logout" size={18} />
                退出账户
              </button>
            </div>
            {message && <output className="entry-error">{message}</output>}
          </section>
        ) : (
          <form
            className="entry-form"
            onSubmit={(event) => void login(event)}
            aria-labelledby="admission-title"
            onInput={() => {
              if (invalidCredentials) {
                setInvalidCredentials(false);
                setMessage("");
              }
            }}
          >
            <h1 id="admission-title">登录放映室</h1>
            <div className="entry-fields">
              <div className="entry-field">
                <Icon name="user" size={21} />
                <input
                  id="sw-account"
                  name="username"
                  required
                  maxLength={64}
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder=" "
                  aria-invalid={invalidCredentials || undefined}
                  aria-describedby={
                    invalidCredentials ? "entry-feedback" : undefined
                  }
                />
                <label htmlFor="sw-account">账户名称</label>
              </div>
              <div className="entry-field">
                <Icon name="lock" size={21} />
                <input
                  id="sw-password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  required
                  maxLength={128}
                  autoComplete="current-password"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder=" "
                  aria-invalid={invalidCredentials || undefined}
                  aria-describedby={
                    invalidCredentials ? "entry-feedback" : undefined
                  }
                  onKeyUp={(event) =>
                    setCapsLock(event.getModifierState("CapsLock"))
                  }
                  onBlur={() => setCapsLock(false)}
                />
                <label htmlFor="sw-password">账户密码</label>
                <button
                  className="entry-reveal"
                  type="button"
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowPassword((value) => !value)}
                >
                  <Icon name={showPassword ? "eye-off" : "eye"} size={21} />
                </button>
              </div>
            </div>
            {capsLock && (
              <p className="entry-caps" role="status">
                大写锁定已开启
              </p>
            )}
            {logoutUnconfirmed && !message && (
              <div className="entry-error" role="alert">
                本页已退出，服务器尚未确认。
                <button
                  className="button-quiet"
                  type="button"
                  onClick={retryLogout}
                >
                  重试退出
                </button>
              </div>
            )}
            {message && (
              <output id="entry-feedback" className="entry-error" role="alert">
                <Icon name="alert" size={18} />
                {message}
              </output>
            )}
            <button
              type="submit"
              className="entry-submit button-primary"
              aria-busy={submitting}
              disabled={submitting}
            >
              {submitting ? (
                <>
                  <ReelPulse />
                  正在登录
                </>
              ) : (
                <>
                  进入放映室
                  <Icon name="arrow-right" size={21} />
                </>
              )}
            </button>
          </form>
        )}
      </div>
      <div className="entry-dock glass" role="group" aria-label="背景光效">
        <button
          type="button"
          className="entry-toggle"
          aria-label={paused ? "继续背景动画" : "暂停背景动画"}
          title={paused ? "继续背景动画" : "暂停背景动画"}
          onClick={() => setPaused((value) => !value)}
        >
          <Icon name={paused ? "play" : "pause"} size={17} />
        </button>
        {tones.map(([key, label]) => (
          <button
            type="button"
            key={key}
            title={label}
            aria-label={label}
            aria-pressed={tone === key}
            data-swatch={key}
            onClick={() => setTone(key)}
          >
            <i />
          </button>
        ))}
      </div>
      {helpOpen && <AdmissionHelp onClose={() => setHelpOpen(false)} />}
    </main>
  );
}

const tones = [
  ["tide", "潮汐蓝"],
  ["iris", "鸢尾紫"],
  ["ember", "晚霞橙"],
] as const;
function ReelPulse() {
  return (
    <span className="entry-pulse" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

function AdmissionHelp({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      className="entry-guide glass"
      ref={ref}
      aria-labelledby="entry-guide-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="entry-guide__body">
        <header>
          <h2 id="entry-guide-title">观影帮助</h2>
          <button
            className="icon-button"
            type="button"
            onClick={onClose}
            aria-label="关闭帮助"
          >
            <Icon name="x" size={18} />
          </button>
        </header>
        <div>
          <Icon name="user" />
          <section>
            <h3>如何登录？</h3>
            <p>使用主持人分配的账户和密码。忘记密码时，请联系主持人重置。</p>
          </section>
        </div>
        <div>
          <Icon name="film" />
          <section>
            <h3>怎样加入放映？</h3>
            <p>
              登录后会自动加入语音频道。放映室开场时自动进入，点「跟随播放」或「观看直播」就能一起看。
            </p>
          </section>
        </div>
        <div>
          <Icon name="headphones" />
          <section>
            <h3>听不到声音？</h3>
            <p>
              先检查节目和通话各自的音量。浏览器拦截声音时，点「启用语音收听」。
            </p>
            <p>
              首次登录默认关麦。关闭放映室不结束通话，可在语音频道中单独退出。
            </p>
          </section>
        </div>
        <Link className="button-quiet" to="/diagnostics" state="login-help">
          <Icon name="activity" size={19} />
          连接诊断
          <Icon name="chevron-right" size={16} />
        </Link>
      </div>
    </dialog>
  );
}

function waitingText(destination: AccountDestination) {
  if (destination.state === "taken-over") {
    return {
      title: "正在其他设备观看",
      body: "接管后，另一台设备将停止播放。语音可独立加入或退出。",
    };
  }
  if (destination.state !== "waiting") {
    return { title: "正在进入放映室", body: "请稍候。" };
  }
  if (destination.reason === "room-full") {
    return {
      title: "放映室已满",
      body: "有空位时自动入场，语音不受影响。",
    };
  }
  if (destination.reason === "removed") {
    return {
      title: "本场席位已被移出",
      body: "当前场次结束后，下次开房可再次进入。",
    };
  }
  if (destination.reason === "left") {
    return {
      title: "你已主动离开本场",
      body: "本场不再自动进入；下次开房会恢复。",
    };
  }
  return {
    title: "放映室尚未开放",
    body: "主持人开场后自动进入放映室。",
  };
}
