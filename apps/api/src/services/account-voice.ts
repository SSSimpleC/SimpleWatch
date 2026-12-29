import { v7 as uuidv7 } from "uuid";

import type { AppDatabase } from "../database.js";
import { AppError, conflict, forbidden, unauthorized } from "../errors.js";
import type { AccountSession } from "./auth-service.js";
import type { OutboxService } from "./outbox-service.js";
import type { TransportService } from "./transport-service.js";

// Reserved v4 channel, outside the v7 screening-room namespace. The existing
// worker can still enumerate voice:<UUID> and remove exact identities.
export const VOICE_CHANNEL_ID = "00000000-0000-4000-8000-000000000003";

interface VoiceLease {
  readonly accountId: string;
  readonly deviceId: string;
  readonly identity: string;
}

// Each change creates a fresh snapshot, including a release to an empty slot.
// A slow signer must not resurrect an earlier empty -> joined -> empty state.
type VoiceSlot =
  | { readonly lease: VoiceLease }
  | {
      readonly lease: null;
      readonly identity: string;
      readonly removal: Promise<boolean>;
    };

function draining() {
  return new AppError(
    503,
    "VOICE_UNAVAILABLE",
    "旧语音连接尚未断开，请稍后重试",
  );
}

function replaced() {
  return conflict("VOICE_REPLACED", "语音连接已失效，请手动重新加入");
}

/** One API process. A restart deliberately invalidates every outstanding grant. */
export class AccountVoice {
  private readonly slots = new Map<string, VoiceSlot>();

  public constructor(
    private readonly database: AppDatabase,
    private readonly now: () => number,
    private readonly outbox: OutboxService,
    private readonly transport: TransportService,
  ) {}

  public async join(
    session: AccountSession,
    previousIdentity?: string,
    disconnected?: () => boolean,
  ) {
    const accountId = session.account_id;
    const before = this.slots.get(accountId);
    const current = before?.lease;
    // A refresh after an API restart can carry a tab's old participant ID,
    // but no slot survives that restart. Only issue an entirely new identity
    // into a still-empty slot (CAS below). A tombstone is an explicit leave,
    // not an empty slot. The old JWT never becomes valid again.
    const prefix = `v3:${accountId}:`;
    const freshSlot =
      !before &&
      !!previousIdentity &&
      previousIdentity.startsWith(prefix) &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        previousIdentity.slice(prefix.length),
      );
    // Only an explicit join may take over. Retries use compare-and-swap,
    // including between tabs sharing a cookie or an A -> B -> A handoff.
    if (
      previousIdentity !== undefined &&
      !freshSlot &&
      (current?.identity !== previousIdentity ||
        current.deviceId !== session.device_id)
    )
      throw replaced();
    const members = this.database
      .prepare(
        `SELECT id, id AS accountId, username AS nickname FROM accounts
         WHERE enabled = 1 ORDER BY role, username_folded LIMIT 7`,
      )
      .all() as Array<{ id: string; accountId: string; nickname: string }>;
    if (members.length > 6)
      throw conflict("VOICE_CAPACITY", "语音仅支持六个固定账户");
    const lease: VoiceLease = {
      accountId,
      deviceId: session.device_id,
      identity: `v3:${accountId}:${uuidv7()}`,
    };
    if (!this.authorized(lease)) throw unauthorized();
    // Keep the current SID valid throughout provisioning and signing. Neither
    // a failed CreateRoom nor a competing login may tear down the winner.
    const credential = await this.transport.signVoiceCredential(
      session,
      VOICE_CHANNEL_ID,
      lease.identity,
    );
    if (before?.lease === null && !(await before.removal)) {
      // A previous release could not confirm the old participant's absence.
      if (
        !(await this.transport.removeVoiceParticipant(
          VOICE_CHANNEL_ID,
          before.identity,
        ))
      )
        throw draining();
    }
    if (!this.authorized(lease)) throw unauthorized();
    // A cancelled sign-in on B must not evict a still-connected A.
    if (disconnected?.() || this.slots.get(accountId) !== before)
      throw replaced();

    if (current) {
      const next = this.release(current);
      const removed = await next.removal;
      if (disconnected?.() || this.slots.get(accountId) !== next)
        throw replaced();
      if (!removed) throw draining();
      if (!this.authorized(lease)) throw unauthorized();
    }
    this.slots.set(accountId, { lease });
    return {
      ...credential,
      members,
      ...(freshSlot && { listenOnlyOnEntry: true }),
    };
  }

  public leave(session: AccountSession, identity: string) {
    const lease = this.slots.get(session.account_id)?.lease;
    if (lease?.identity === identity && lease.deviceId === session.device_id)
      this.release(lease);
  }

  public remove(session: AccountSession, accountId: string, identity: string) {
    if (session.role !== "host") throw forbidden("只有主持人可以移出语音成员");
    if (session.account_id === accountId) throw forbidden("不能移出自己");

    // Compare and release without yielding: a stale menu must never target
    // the same account's next connection, even on the same device.
    const lease = this.slots.get(accountId)?.lease;
    if (lease?.identity !== identity)
      throw conflict("VOICE_TARGET_CHANGED", "对方已离开或更换了语音连接");
    this.release(lease);
  }

  // Also called by the outbox poller: CLI password changes and natural
  // expiry do not pass through the API's logout handler.
  public sweep() {
    for (const { lease } of this.slots.values()) {
      if (lease && !this.authorized(lease)) this.release(lease);
    }
  }

  public invalidRtcIdentities(channel: string, identities: readonly string[]) {
    const requested = [...new Set(identities)];
    // Retired per-screening JWTs must never be accepted as voice leases.
    if (channel !== VOICE_CHANNEL_ID) return requested;
    return requested.filter((identity) => {
      const lease = this.slots.get(identity.split(":")[1] ?? "")?.lease;
      return lease?.identity !== identity || !this.authorized(lease);
    });
  }

  public participantJoined(
    channel: string,
    identity: string,
    dedupeKey: string,
  ) {
    if (this.invalidRtcIdentities(channel, [identity]).length) {
      this.outbox.enqueueRemoveParticipant(
        channel,
        identity,
        dedupeKey,
        identity,
      );
      void this.transport.removeVoiceParticipant(channel, identity);
    }
  }

  private authorized(lease: VoiceLease): boolean {
    const now = this.now();
    // A login gets a fresh device ID; only legitimate cookie rotation keeps it.
    return !!this.database
      .prepare(
        `SELECT 1 FROM account_sessions s JOIN accounts a ON a.id = s.account_id
         WHERE a.id = ? AND a.enabled = 1 AND s.device_id = ?
           AND s.revoked_at IS NULL AND s.idle_expires_at > ?
           AND s.absolute_expires_at > ?`,
      )
      .get(lease.accountId, lease.deviceId, now, now);
  }

  private release(lease: VoiceLease) {
    this.outbox.enqueueRemoveParticipant(
      VOICE_CHANNEL_ID,
      lease.accountId,
      `voice:${lease.identity}`,
      lease.identity,
    );
    const next = {
      lease: null,
      identity: lease.identity,
      removal: this.transport.removeVoiceParticipant(
        VOICE_CHANNEL_ID,
        lease.identity,
      ),
    };
    this.slots.set(lease.accountId, next);
    return next;
  }
}
