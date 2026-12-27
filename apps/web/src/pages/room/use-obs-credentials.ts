import { useEffect, useState } from "react";
import { api, ApiError, openScreenRequest } from "../../api.js";
import { confirmAction } from "../../components/ConfirmAction.js";
import { useSession } from "../../store.js";

type Config = { url: string; token: string };
type View = { config: Config | null; error: string };

function checked(value: Config): Config {
  if (
    typeof value?.url !== "string" ||
    !value.url ||
    typeof value.token !== "string" ||
    !value.token
  )
    throw new Error("OBS 配置不完整");
  return { url: value.url, token: value.token };
}

/** One short-lived owner per live host seat. Never cache OBS secrets in Query. */
export function createObsCredentials(
  roomId: string,
  currentSeat: () => boolean,
  update: (view: View) => void,
) {
  let disposed = false;
  let busy = false;
  let cancel: (() => void) | undefined;
  let config: Config | null = null;
  const current = () => !disposed && currentSeat();
  function show(next: Config | null, error = "") {
    if (!current()) return;
    config = next;
    update({ config, error });
  }

  async function read(previous?: Config) {
    show(null);
    const request = openScreenRequest<Config>(
      `/api/v1/rooms/${roomId}/live/publish-config`,
    );
    cancel = () => request.cancel();
    try {
      const result = checked(await request.response);
      // A timed-out POST could still finish after this GET. Don't immediately
      // offer an unchanged key for copying or another rotation.
      if (previous && result.url === previous.url)
        show(null, "尚未确认是否重置成功，请稍后重新获取配置。");
      else show(result);
    } catch (error) {
      show(
        null,
        previous
          ? "重置结果未确认，请重新获取配置，无需再次重置。"
          : error instanceof ApiError
            ? error.message
            : "未能读取 OBS 配置，请检查网络后重试。",
      );
    } finally {
      cancel = undefined;
    }
  }

  async function retry() {
    if (!current() || busy || config) return;
    busy = true;
    try {
      await read();
    } finally {
      busy = false;
    }
  }

  async function rotate() {
    if (!current() || busy || !config || !useSession.getState().adminCsrf)
      return;
    busy = true;
    try {
      const confirmation = "重新生成OBS配置";
      const accepted = await confirmAction({
        title: "重置推流凭据？",
        message:
          "旧地址和密钥将立即失效，使用它们的推流会中断。仅更改编码器或码率无需重置。",
        confirm: "重置凭据",
        requiredText: confirmation,
        danger: true,
      });
      const { adminCsrf, account } = useSession.getState();
      if (!accepted || !current() || !adminCsrf || account?.role !== "host")
        return;
      const previous = config;
      show(null);
      const abort = new AbortController();
      cancel = () => abort.abort();
      const timer = window.setTimeout(cancel, 12_000);
      try {
        const result = checked(
          await api<Config>("/api/v1/admin/obs-credentials/rotate", {
            method: "POST",
            signal: abort.signal,
            headers: { "x-csrf-token": adminCsrf },
            body: JSON.stringify({ confirmation }),
          }),
        );
        show(result);
      } catch (error) {
        if (!current()) return;
        if (
          error instanceof ApiError &&
          [400, 401, 403, 404, 422].includes(error.status)
        )
          show(null, error.message);
        else await read(previous); // The response can be lost after commit. Never replay the POST.
      } finally {
        window.clearTimeout(timer);
        cancel = undefined;
      }
    } finally {
      busy = false;
    }
  }

  return {
    retry,
    rotate,
    dispose() {
      disposed = true;
      config = null;
      cancel?.();
    },
  };
}

type Seat = {
  enabled: boolean;
  roomId: string;
  memberId: string | null;
  adminCsrf: string | null;
  guardCurrentSeat: () => () => boolean;
};

export function useObsCredentials({
  enabled,
  roomId,
  memberId,
  adminCsrf,
  guardCurrentSeat,
}: Seat) {
  const [view, setView] = useState<
    | (View & {
        roomId: string;
        memberId: string;
        owner: ReturnType<typeof createObsCredentials>;
      })
    | null
  >(null);
  useEffect(() => {
    setView(null);
    if (!enabled || !memberId) return;
    const owner = createObsCredentials(roomId, guardCurrentSeat(), (next) =>
      setView({ ...next, roomId, memberId, owner }),
    );
    void owner.retry();
    return () => owner.dispose();
  }, [enabled, roomId, memberId]);

  const active =
    enabled && view?.roomId === roomId && view.memberId === memberId
      ? view
      : null;
  return {
    config: active?.config ?? null,
    error: active?.error ?? "",
    retry: () => active?.owner.retry(),
    rotate: () => (adminCsrf ? active?.owner.rotate() : undefined),
  };
}
