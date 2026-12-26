import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as tus from "tus-js-client";

import { adminQueryKeys } from "../../admin-data.js";
import { api, ApiError } from "../../api.js";
import { confirmAction } from "../../components/ConfirmAction.js";
import { currentSessionGeneration } from "../../session-generation.js";
import { SESSION_RELEASE_EVENT } from "../../session-lifecycle.js";
import { useSession } from "../../store.js";

interface UploadProgress {
  filename: string;
  uploaded: number;
  total: number;
  bytesPerSecond: number;
  state:
    | "authorizing"
    | "uploading"
    | "cancelling"
    | "processing"
    | "cancelled"
    | "failed";
  message?: string;
}

interface UploadAuthorization {
  uploadId: string;
  tusEndpoint: string;
  uploadToken: string;
}

interface Task {
  readonly filename: string;
  readonly owner: string;
  readonly generation: number;
  readonly controller: AbortController;
  uploadId?: string;
  client?: tus.Upload;
  finalChunkStarted: boolean;
  stopping: boolean;
}

function sameHost(id: string, generation: number) {
  const state = useSession.getState();
  return (
    currentSessionGeneration() === generation &&
    state.account?.id === id &&
    state.account.role === "host" &&
    !!state.adminCsrf
  );
}

// DetailedError.message includes the upload URL and response body.
function failureMessage(error: unknown) {
  if (error instanceof ApiError) return error.message;
  const status =
    error instanceof tus.DetailedError
      ? error.originalResponse?.getStatus()
      : undefined;
  if (status === 401 || status === 403) return "上传授权已失效，请重新选择影片";
  if (status === 413) return "文件超过上传上限，请选择较小的影片";
  if (status === 507) return "云端空间不足，释放空间后请重新上传";
  return status
    ? `上传中断（${status}），请重新选择影片`
    : "上传中断，请检查网络后重新选择影片";
}

/** One file belongs to this Host and this mounted console, not to a tab. */
export function useStudioUpload() {
  const queryClient = useQueryClient();
  const task = useRef<Task | null>(null);
  const mounted = useRef(false);
  const leaving = useRef(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [departing, setDeparting] = useState(false);
  const uploading =
    progress?.state === "authorizing" ||
    progress?.state === "uploading" ||
    progress?.state === "cancelling";
  const owns = (job: Task) =>
    mounted.current &&
    task.current === job &&
    sameHost(job.owner, job.generation);

  useLayoutEffect(() => {
    mounted.current = true;
    // A forced exit is not permission to delete anything. Also stop pending
    // authorization and retry timers, not only an in-flight PATCH request.
    const release = () => {
      const job = task.current;
      task.current = null;
      job?.controller.abort();
      void job?.client?.abort(false).catch(() => undefined);
      if (mounted.current) setProgress(null);
    };
    const unsubscribe = useSession.subscribe((next, previous) => {
      if (
        next.account?.id !== previous.account?.id ||
        !next.adminCsrf ||
        next.account?.role !== "host"
      )
        release();
    });
    window.addEventListener(SESSION_RELEASE_EVENT, release);
    window.addEventListener("pagehide", release);
    return () => {
      mounted.current = false;
      unsubscribe();
      window.removeEventListener(SESSION_RELEASE_EVENT, release);
      window.removeEventListener("pagehide", release);
      release();
    };
  }, []);

  useEffect(() => {
    if (!uploading) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!task.current) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);

  async function start(file: File) {
    const { account, adminCsrf } = useSession.getState();
    if (
      !account ||
      account.role !== "host" ||
      !adminCsrf ||
      !mounted.current ||
      task.current ||
      leaving.current
    )
      return;
    const job: Task = {
      filename: file.name,
      owner: account.id,
      generation: currentSessionGeneration(),
      controller: new AbortController(),
      stopping: false,
      finalChunkStarted: false,
    };
    task.current = job;
    setProgress({
      filename: file.name,
      uploaded: 0,
      total: file.size,
      bytesPerSecond: 0,
      state: "authorizing",
    });
    const running = () => owns(job) && !job.stopping;
    const fail = (error: unknown) => {
      if (!running()) return;
      task.current = null;
      setProgress(
        (previous) =>
          previous && {
            ...previous,
            state: "failed",
            message: failureMessage(error),
          },
      );
    };
    try {
      const auth = await api<UploadAuthorization>("/api/v1/uploads/authorize", {
        method: "POST",
        headers: { "x-csrf-token": adminCsrf },
        signal: job.controller.signal,
        body: JSON.stringify({
          filename: file.name,
          bytes: file.size,
          mime: file.type || "application/octet-stream",
        }),
      });
      if (!running()) return;
      job.uploadId = auth.uploadId;
      setProgress(
        (previous) => previous && { ...previous, state: "uploading" },
      );
      let speed = { at: performance.now(), bytes: 0, smoothed: 0 };
      const chunkSize = 16 * 1024 * 1024;
      const client = new tus.Upload(file, {
        endpoint: auth.tusEndpoint,
        headers: { "Upload-Token": auth.uploadToken },
        metadata: {
          filename: file.name,
          filetype: file.type || "application/octet-stream",
        },
        chunkSize,
        retryDelays: [0, 1000, 3000, 5000],
        storeFingerprintForResuming: false,
        onBeforeRequest(request) {
          // tus can finish opening a file or slicing a chunk after abort().
          if (!running()) {
            void client.abort(false).catch(() => undefined);
            throw new DOMException("Upload stopped", "AbortError");
          }
          if (request.getMethod() === "PATCH") {
            const offset = request.getHeader("Upload-Offset");
            if (
              offset === undefined ||
              !Number.isFinite(Number(offset)) ||
              Number(offset) + chunkSize >= file.size
            )
              job.finalChunkStarted = true;
          }
        },
        onProgress(uploaded, total) {
          if (!running()) return;
          const at = performance.now();
          const elapsed = Math.max(1, at - speed.at) / 1000;
          const instant = Math.max(0, (uploaded - speed.bytes) / elapsed);
          const smoothed = !speed.smoothed
            ? instant
            : speed.smoothed * 0.72 + instant * 0.28;
          speed = { at, bytes: uploaded, smoothed };
          setProgress(
            (previous) =>
              previous && {
                ...previous,
                uploaded,
                total,
                bytesPerSecond: smoothed,
              },
          );
        },
        onError: fail,
        onSuccess() {
          if (!running()) return;
          task.current = null;
          setProgress(
            (previous) =>
              previous && {
                ...previous,
                uploaded: previous.total,
                state: "processing",
                message: "上传完成，检片结果见下方片库",
              },
          );
          void queryClient.invalidateQueries({
            queryKey: adminQueryKeys.media,
          });
        },
      });
      job.client = client;
      client.start();
    } catch (error) {
      fail(error);
    }
  }

  async function stop() {
    const job = task.current;
    if (!job || !owns(job) || job.stopping) return;
    job.stopping = true;
    setProgress(
      (previous) =>
        previous && {
          ...previous,
          state: "cancelling",
          message: "正在终止上传…",
        },
    );
    job.controller.abort();
    let message = "本条上传已停止";
    try {
      await job.client?.abort(false);
      if (!owns(job)) return;
      // The server also accepts DELETE while state=received. Once a final
      // PATCH may have arrived, even a status lookup cannot eliminate that
      // race. Never delete that file while its acknowledgement is in flight.
      if (job.finalChunkStarted) {
        message = "已停止发送。最后一段可能已送达，请查看片库确认。";
      } else if (job.uploadId) {
        const csrf = useSession.getState().adminCsrf;
        if (!csrf) return;
        await api<void>(`/api/v1/uploads/${encodeURIComponent(job.uploadId)}`, {
          method: "DELETE",
          headers: { "x-csrf-token": csrf },
          signal: AbortSignal.timeout(8000),
        });
        message = "本条上传已终止，临时数据已清理";
      }
    } catch {
      message = "已停止发送，未能确认临时数据已清理";
    }
    if (!owns(job)) return;
    task.current = null;
    setProgress(
      (previous) =>
        previous && {
          ...previous,
          state: "cancelled",
          bytesPerSecond: 0,
          message,
        },
    );
  }

  async function beforeLeaving(
    label: string,
    proceed: () => Promise<void> | void,
  ) {
    const { account } = useSession.getState();
    const job = task.current;
    if (!account || account.role !== "host" || leaving.current || job?.stopping)
      return;
    const generation = currentSessionGeneration();
    const path = window.location.href;
    const current = () =>
      mounted.current &&
      sameHost(account.id, generation) &&
      window.location.href === path;
    leaving.current = true;
    setDeparting(true);
    try {
      if (job) {
        const confirmed = await confirmAction({
          title: `停止上传并${label}？`,
          message: `《${job.filename}》正在上传。取消可留在控制台继续上传；离开只会停止未完成的传输。`,
          confirm: `停止并${label}`,
          danger: true,
        });
        if (!confirmed || !current()) return;
        if (task.current === job) await stop();
      }
      if (current() && !task.current) await proceed();
    } finally {
      leaving.current = false;
      if (mounted.current) setDeparting(false);
    }
  }

  return {
    start,
    stop,
    progress,
    uploading,
    beforeLeaving,
    departing,
    dismiss: () => {
      if (!task.current) setProgress(null);
    },
  };
}
