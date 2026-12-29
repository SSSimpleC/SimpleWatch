import { api } from "./api.js";
import type { ScreeningBootstrap } from "./voice-credentials.js";
import { currentSessionGeneration } from "./session-generation.js";

type Pending = {
  controller: AbortController;
  read: Promise<ScreeningBootstrap>;
  subscribers: number;
};

// A bootstrap rotates CSRF. Let independent recoveries of *this* seat share
// only the in-flight read. No token cache, storage or cross-tab messaging.
// Account, member, lease and intent are rechecked by each consumer.
const reads = new Map<string, Pending>();

export function refreshSeat(
  roomId: string,
  stamp: string | null | undefined,
  signal: AbortSignal,
): Promise<ScreeningBootstrap> {
  signal.throwIfAborted();
  const path = `/api/v1/rooms/${roomId}/bootstrap`;
  if (!stamp) return api<ScreeningBootstrap>(path, { signal });
  const key = JSON.stringify([currentSessionGeneration(), roomId, stamp]);
  let pending = reads.get(key);
  if (!pending) {
    const controller = new AbortController();
    const task = {
      controller,
      subscribers: 0,
      read: api<ScreeningBootstrap>(path, {
        signal: controller.signal,
        headers: { "x-expected-seat": stamp },
      }),
    };
    reads.set(key, task);
    const forget = () => {
      if (reads.get(key) === task) reads.delete(key);
    };
    void task.read.then(forget, forget);
    pending = task;
  }
  const shared = pending;
  shared.subscribers++;
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (--shared.subscribers === 0) {
        if (reads.get(key) === shared) reads.delete(key);
        shared.controller.abort();
      }
      reject(new DOMException("操作已取消", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void shared.read.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error instanceof Error ? error : new Error("无法恢复席位"));
      },
    );
  });
}
