import { isIP } from "node:net";
import { performance } from "node:perf_hooks";

import { AppError } from "./errors.js";

export function clientAddress(
  peer: string,
  forwarded: string | string[] | undefined,
  proxy: string | undefined,
): string {
  // Only the direct Caddy hop replaces incoming X-Forwarded-For.
  if (
    proxy &&
    peer === proxy &&
    typeof forwarded === "string" &&
    isIP(forwarded)
  )
    return forwarded;
  return peer;
}

export function loginBusy(): AppError {
  return new AppError(429, "RATE_LIMITED", "登录请求过于频繁，请稍后重试");
}

// One App process owns credential checks. Never retain an unbounded list of passwords.
export class LoginAdmission {
  private tail = Promise.resolve();
  private readonly pending = new Set<string>();
  private nextStart = 0;

  public constructor(
    private readonly sleep: (milliseconds: number) => Promise<void>,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  public async run<T>(
    pair: string,
    check: () => void,
    verify: () => Promise<T>,
  ): Promise<T> {
    if (this.pending.size >= 6 || this.pending.has(pair)) throw loginBusy();
    check();
    const queued = this.clock();
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pending.add(pair);
    try {
      await previous;
      const delay = this.nextStart - this.clock();
      if (delay > 0) await this.sleep(Math.ceil(delay));
      if (this.clock() - queued > 9000) throw loginBusy();
      // A preceding verification may have just exhausted the shared budget.
      check();
      this.nextStart = this.clock() + 1000;
      return await verify();
    } finally {
      this.pending.delete(pair);
      release();
    }
  }
}
