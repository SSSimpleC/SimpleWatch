import { useSyncExternalStore, type MouseEvent } from "react";
import type { Upload } from "tus-js-client";

import { currentSessionGeneration } from "../../session-generation.js";
import { SESSION_RELEASE_EVENT } from "../../session-lifecycle.js";
import { useSession } from "../../store.js";

export interface UploadProgress {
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

export interface StudioTask {
  readonly filename: string;
  readonly owner: string;
  readonly generation: number;
  readonly controller: AbortController;
  uploadId?: string;
  client?: Upload;
  finalChunkStarted: boolean;
  stopping: boolean;
}

export function sameHost(id: string, generation: number) {
  const state = useSession.getState();
  return (
    currentSessionGeneration() === generation &&
    state.account?.id === id &&
    state.account.role === "host" &&
    !!state.adminCsrf
  );
}

// One in-memory owner per document. A terminal notice keeps the identity,
// never the file, client, upload token or query client.
interface Transfer {
  owner: string;
  generation: number;
  progress: Readonly<UploadProgress>;
  task: StudioTask | null;
}

let transfer: Transfer | null = null;
let allowed = false;
let unsubscribe: (() => void) | undefined;
const listeners = new Set<() => void>();

function subscribe(update: () => void) {
  listeners.add(update);
  return () => listeners.delete(update);
}

function emit() {
  listeners.forEach((update) => update());
}

function current() {
  return allowed && transfer && sameHost(transfer.owner, transfer.generation)
    ? transfer
    : null;
}

export function getStudioTransferProgress() {
  return current()?.progress ?? null;
}

export function useStudioTransferProgress() {
  return useSyncExternalStore(subscribe, getStudioTransferProgress);
}

export function getStudioTask() {
  return current()?.task ?? null;
}

/** Intercept only same-tab links that would drop the upload at route commit.
 * Leave trusted links alone so React Router preserves their state and replace. */
export function studioDepartureLink(
  event: MouseEvent<HTMLElement>,
  roomPath: string | null,
) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !(event.target instanceof Element)
  )
    return null;
  const link = event.target.closest<HTMLAnchorElement>("a[href]");
  if (
    !link ||
    (link.target && link.target.toLowerCase() !== "_self") ||
    link.origin !== window.location.origin ||
    link.hasAttribute("download") ||
    /^\/admin\/?$/i.test(link.pathname) ||
    (roomPath &&
      (link.pathname === roomPath ||
        /^\/(settings|diagnostics)\/?$/i.test(link.pathname)))
  )
    return null;
  return link;
}

function warn(event: BeforeUnloadEvent) {
  if (!getStudioTask()) return;
  event.preventDefault();
  event.returnValue = true;
}

export function releaseStudioTransfer() {
  if (!transfer) return;
  const job = transfer.task;
  transfer = null;
  unsubscribe?.();
  unsubscribe = undefined;
  window.removeEventListener("beforeunload", warn);
  window.removeEventListener("pagehide", releaseStudioTransfer);
  window.removeEventListener(SESSION_RELEASE_EVENT, releaseStudioTransfer);
  // Forced departure is not consent to DELETE, even during authorization.
  job?.controller.abort();
  void job?.client?.abort(false).catch(() => undefined);
  emit();
}

function checkOwner() {
  if (!current()) releaseStudioTransfer();
}

/** Called by the route owner at commit, not by screen unmount cleanups. */
export function setStudioTransferSurface(next: boolean) {
  allowed = next;
  checkOwner();
}

export function dismissStudioTransfer() {
  if (!transfer?.task) releaseStudioTransfer();
}

export function beginStudioTransfer(file: File): StudioTask | null {
  checkOwner();
  const owner = useSession.getState().account?.id;
  const generation = currentSessionGeneration();
  if (!allowed || !owner || !sameHost(owner, generation) || transfer?.task)
    return null;
  const task: StudioTask = {
    filename: file.name,
    owner,
    generation,
    controller: new AbortController(),
    stopping: false,
    finalChunkStarted: false,
  };
  if (!transfer) {
    unsubscribe = useSession.subscribe(checkOwner);
    window.addEventListener(SESSION_RELEASE_EVENT, releaseStudioTransfer);
    window.addEventListener("pagehide", releaseStudioTransfer);
  }
  window.addEventListener("beforeunload", warn);
  transfer = {
    owner,
    generation,
    task,
    progress: {
      filename: file.name,
      uploaded: 0,
      total: file.size,
      bytesPerSecond: 0,
      state: "authorizing",
    },
  };
  emit();
  return task;
}

export function updateStudioTransfer(
  task: StudioTask,
  patch: Partial<UploadProgress>,
) {
  const value = current();
  if (value?.task !== task) return;
  value.progress = { ...value.progress, ...patch };
  if (
    patch.state === "processing" ||
    patch.state === "failed" ||
    patch.state === "cancelled"
  ) {
    value.task = null;
    window.removeEventListener("beforeunload", warn);
  }
  emit();
}
