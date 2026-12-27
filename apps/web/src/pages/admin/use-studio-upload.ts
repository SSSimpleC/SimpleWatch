import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import * as tus from "tus-js-client";

import { adminQueryKeys } from "../../admin-data.js";
import { api, ApiError } from "../../api.js";
import { confirmAction } from "../../components/ConfirmAction.js";
import { currentSessionGeneration } from "../../session-generation.js";
import { useSession } from "../../store.js";
import {
  beginStudioTransfer,
  dismissStudioTransfer,
  getStudioTask,
  sameHost,
  type StudioTask,
  updateStudioTransfer,
  useStudioTransferProgress,
} from "./studio-transfer.js";

interface UploadAuthorization {
  uploadId: string;
  tusEndpoint: string;
  uploadToken: string;
}

// A rejected application session is different from an expired tus token.
// Leave a useful error but never show file details to an unverified session.
function reportSessionLoss(job: StudioTask, error: unknown) {
  if (
    !(error instanceof ApiError) ||
    error.status !== 401 ||
    error.code !== "UNAUTHORIZED"
  )
    return false;
  updateStudioTransfer(job, {
    state: "failed",
    filename: "登录已失效",
    uploaded: 0,
    total: 0,
    bytesPerSecond: 0,
    message: "请重新登录后查看片库，确认上传状态。",
  });
  return true;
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

// The transport must not capture a mounted screen or its React state.
export async function startStudioUpload(file: File, queryClient: QueryClient) {
  const { adminCsrf } = useSession.getState();
  if (!adminCsrf) return;
  const job = beginStudioTransfer(file);
  if (!job) return;
  const running = () => getStudioTask() === job && !job.stopping;
  const fail = (error: unknown) => {
    if (!running() || reportSessionLoss(job, error)) return;
    updateStudioTransfer(job, {
      state: "failed",
      message: failureMessage(error),
    });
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
    updateStudioTransfer(job, { state: "uploading" });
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
        updateStudioTransfer(job, {
          uploaded,
          total,
          bytesPerSecond: smoothed,
        });
      },
      onError: fail,
      onSuccess() {
        if (!running()) return;
        updateStudioTransfer(job, {
          uploaded: file.size,
          state: "processing",
          message: "上传完成，检片结果见下方片库",
        });
        if (!sameHost(job.owner, job.generation)) return;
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

export async function stopStudioUpload() {
  const job = getStudioTask();
  if (!job || job.stopping) return;
  job.stopping = true;
  updateStudioTransfer(job, {
    state: "cancelling",
    message: "正在终止上传…",
  });
  job.controller.abort();
  let message = "本条上传已停止";
  try {
    await job.client?.abort(false);
    if (getStudioTask() !== job) return;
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
  } catch (error) {
    if (reportSessionLoss(job, error)) return;
    message = "已停止发送，未能确认临时数据已清理";
  }
  if (getStudioTask() !== job) return;
  updateStudioTransfer(job, {
    state: "cancelled",
    bytesPerSecond: 0,
    message,
  });
}

/** Only the departure dialog belongs to this mounted console. */
export function useStudioUpload() {
  const queryClient = useQueryClient();
  const mounted = useRef(false);
  const leaving = useRef(false);
  const [departing, setDeparting] = useState(false);
  const progress = useStudioTransferProgress();
  const uploading =
    progress?.state === "authorizing" ||
    progress?.state === "uploading" ||
    progress?.state === "cancelling";

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function start(file: File) {
    if (mounted.current && !leaving.current)
      await startStudioUpload(file, queryClient);
  }

  async function stop() {
    if (mounted.current) await stopStudioUpload();
  }

  async function beforeLeaving(
    label: string,
    proceed: () => Promise<void> | void,
  ) {
    const { account } = useSession.getState();
    const job = getStudioTask();
    if (
      !mounted.current ||
      !account ||
      account.role !== "host" ||
      leaving.current ||
      job?.stopping
    )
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
        if (getStudioTask() === job) await stop();
      }
      if (current() && !getStudioTask()) await proceed();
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
    dismiss: dismissStudioTransfer,
  };
}
