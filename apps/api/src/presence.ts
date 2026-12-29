import type { ServerResponse } from "node:http";
import type { FastifyReply } from "fastify";

import { AppError } from "./errors.js";
import type { AccountSession, AuthService } from "./services/auth-service.js";

interface Page {
  accountId: string;
  deviceId: string;
  lastFrame: string | null;
}

const expired = 'event: session-expired\ndata: {"state":"expired"}\n\n';

// Open pages only. No room admission, microphone ownership or stored cookie.
export class Presence {
  private readonly pages = new Map<ServerResponse, Page>();
  private timer: NodeJS.Timeout | undefined;
  private queued = false;
  private ticks = 0;
  private closing = false;

  constructor(private readonly auth: AuthService) {}

  public open(reply: FastifyReply, session: AccountSession) {
    const accountId = session.account_id;
    if (
      this.closing ||
      this.pages.size >= 96 ||
      [...this.pages.values()].filter((page) => page.accountId === accountId)
        .length >= 16
    )
      throw new AppError(429, "RATE_LIMITED", "在线状态连接过多，请稍后重试");

    reply.hijack();
    const stream = reply.raw;
    stream.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Accel-Buffering": "no",
    });
    this.pages.set(stream, {
      accountId,
      deviceId: session.device_id,
      lastFrame: null,
    });
    const release = () => {
      if (this.pages.delete(stream)) this.refresh();
    };
    stream.once("close", release);
    stream.once("error", release);
    if (!this.timer) {
      this.timer = setInterval(
        () => this.publish(++this.ticks % 5 === 0),
        2000,
      );
      this.timer.unref();
    }
    this.refresh();
  }

  // Recheck before any delivery, including a membership change between ticks.
  public refresh() {
    if (this.queued || this.closing) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.publish(false);
    });
  }

  private publish(heartbeat: boolean) {
    if (!this.pages.size) return this.stop();
    const owners = new Map(
      [...this.pages.values()].map((p) => [p.deviceId, p.accountId]),
    );
    let active;
    try {
      active = this.auth.refreshPresence([...owners.keys()]);
    } catch {
      // Let EventSource retry a transient failure without claiming logout.
      this.endAll();
      return;
    }
    const valid = new Set<string>();
    const members = new Map<string, { accountId: string; nickname: string }>();
    for (const { accountId, deviceId, nickname } of active) {
      if (owners.get(deviceId) !== accountId) continue;
      valid.add(deviceId);
      members.set(accountId, { accountId, nickname });
    }

    const frame =
      "event: presence\ndata: " +
      JSON.stringify({ members: [...members.values()] }) +
      "\n\n";
    for (const [stream, page] of this.pages) {
      if (stream.destroyed || stream.writableEnded) {
        this.pages.delete(stream);
        this.refresh();
        continue;
      }
      if (!valid.has(page.deviceId)) {
        this.pages.delete(stream);
        stream.end(expired);
        continue;
      }
      const changed = page.lastFrame !== frame;
      if (!changed && !heartbeat) continue;
      page.lastFrame = frame;
      // Presence is a replaceable snapshot. Never queue unbounded writes for
      // a stalled reader; reconnecting will receive the latest snapshot.
      if (!stream.write(changed ? frame : ": keepalive\n\n")) {
        this.pages.delete(stream);
        stream.destroy();
        this.refresh();
      }
    }
    if (!this.pages.size) this.stop();
  }

  private stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.ticks = 0;
  }

  private endAll() {
    this.stop();
    for (const stream of this.pages.keys()) stream.end();
    this.pages.clear();
  }

  public dispose() {
    this.closing = true;
    this.endAll();
  }
}
