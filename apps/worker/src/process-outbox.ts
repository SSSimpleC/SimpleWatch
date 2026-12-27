import { z } from "zod";

export interface LiveKitRoomAdmin {
  removeParticipant(
    room: string,
    identity: string,
    options?: { revokeTokenTs?: bigint },
  ): Promise<void>;
  listParticipants?(room: string): Promise<Array<{ identity: string }>>;
  listRooms?(): Promise<Array<{ name: string }>>;
}

export interface OutboxItem {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly leaseToken: string;
}

interface OutboxDependencies {
  readonly livekit: LiveKitRoomAdmin;
  readonly mediamtxControlUrl: string;
  readonly fetchImpl?: typeof fetch;
}

const rtcPayloadSchema = z.object({
  roomId: z.string().uuid(),
  memberId: z.string().min(1).max(512),
  rtcIdentity: z.string().min(1).max(512).optional(),
});

const mediaPayloadSchema = z.object({
  roomId: z.string().min(1),
  memberId: z.string().min(1),
  sessionIds: z.array(z.string().min(1)).max(512),
});
const drainPayloadSchema = mediaPayloadSchema.extend({
  drainPath: z.string().min(1),
  claimedAtMs: z.number().int().nonnegative(),
});

const MEDIA_SESSION_KICK_BATCH_SIZE = 32;

const sessionPage = z.object({
  itemCount: z.number().int().nonnegative(),
  pageCount: z.number().int().nonnegative(),
  items: z.array(
    z.object({
      id: z.string().min(1),
      state: z.enum(["publish", "read"]),
      path: z.string(),
      created: z.iso.datetime({ offset: true }),
    }),
  ),
});

async function findDrainSessions(
  fetchImpl: typeof fetch,
  controlUrl: string,
  sweep: { drainPath: string; claimedAtMs: number },
): Promise<string[]> {
  const url = new URL("/v3/webrtcsessions/list", controlUrl);
  const signal = AbortSignal.timeout(5000);
  const seen = new Set<string>();
  const matches: string[] = [];
  let count: number | undefined;
  // Finish enumeration before kicking: removals can shift page boundaries.
  for (let page = 0; ; page++) {
    url.searchParams.set("page", String(page));
    const response = await fetchImpl(url, { signal });
    if (!response.ok)
      throw new Error(`MediaMTX 查询会话失败：HTTP ${response.status}`);
    const list = sessionPage.parse(await response.json());
    count ??= list.itemCount;
    if (count !== list.itemCount)
      throw new Error("MediaMTX 分页期间会话已变化");
    for (const entry of list.items) {
      if (seen.has(entry.id)) throw new Error("MediaMTX 会话分页重复");
      seen.add(entry.id);
      if (entry.path !== sweep.drainPath) continue;
      // The gate was already closed at claim time, including that millisecond.
      // A newer session could belong to a successor after this lease expired.
      if (Date.parse(entry.created) > sweep.claimedAtMs)
        throw new Error("发现领取任务后创建的会话，需重新领取并核对");
      matches.push(entry.id);
    }
    if (page + 1 >= list.pageCount) {
      if (seen.size !== list.itemCount)
        throw new Error("MediaMTX 会话列表不完整");
      return matches;
    }
    if (!list.items.length) throw new Error("MediaMTX 会话分页异常");
  }
}

export async function processOutboxItem(
  item: OutboxItem,
  dependencies: OutboxDependencies,
): Promise<void> {
  if (item.kind === "rtc.remove-participant") {
    const payload = rtcPayloadSchema.parse(item.payload);
    try {
      await dependencies.livekit.removeParticipant(
        `voice:${payload.roomId}`,
        payload.rtcIdentity ?? payload.memberId,
      );
    } catch (error) {
      // LiveKit 对已经离开的成员返回 not found；撤销操作应当幂等，
      // 否则 outbox 会无意义地持续重试。
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/participant.+(?:does not exist|not found)|not found/i.test(message)
      ) {
        throw error;
      }
    }
    return;
  }

  if (
    item.kind === "mediamtx.kick-sessions" ||
    item.kind === "mediamtx.drain-path"
  ) {
    const payload = mediaPayloadSchema.parse(item.payload);
    const fetchImpl = dependencies.fetchImpl ?? fetch;
    const failures: Error[] = [];
    const remember = (error: unknown) => {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    };
    const kick = async (sessionIds: string[]) => {
      for (
        let index = 0;
        index < sessionIds.length;
        index += MEDIA_SESSION_KICK_BATCH_SIZE
      ) {
        const chunk = sessionIds.slice(
          index,
          index + MEDIA_SESSION_KICK_BATCH_SIZE,
        );
        const results = await Promise.allSettled(
          chunk.map(async (sessionId) => {
            const response = await fetchImpl(
              new URL(
                `/v3/webrtcsessions/kick/${encodeURIComponent(sessionId)}`,
                dependencies.mediamtxControlUrl,
              ),
              { method: "POST", signal: AbortSignal.timeout(3000) },
            );
            if (!response.ok && response.status !== 404) {
              throw new Error(
                `MediaMTX 会话 ${sessionId} 踢出失败：HTTP ${response.status}`,
              );
            }
          }),
        );
        for (const result of results) {
          if (result.status === "rejected") remember(result.reason);
        }
        if (item.kind === "mediamtx.kick-sessions" && failures[0])
          throw failures[0];
      }
    };
    await kick([...new Set(payload.sessionIds)]);
    if (item.kind === "mediamtx.drain-path") {
      const drain = drainPayloadSchema.parse(item.payload);
      const list = () =>
        findDrainSessions(fetchImpl, dependencies.mediamtxControlUrl, drain);
      // Wait for each batch to settle before paging. A failed recorded kick
      // must not prevent us from reaching an unrecorded OBS publisher.
      try {
        await kick(await list());
      } catch (error) {
        remember(error);
      }
      if (failures.length) {
        // Keep both phases visible within the failure endpoint's 1000-char bound.
        const summary = failures
          .filter((_, index) => index === 0 || index === failures.length - 1)
          .map((failure) => failure.message.slice(0, 480))
          .join("; ");
        throw new AggregateError(failures, summary || "MediaMTX 清理失败");
      }
      // A successful kick is not proof the path is empty. Also allow an
      // in-flight WHIP/WHEP authorization to become visible before releasing it.
      await new Promise((resolve) => setTimeout(resolve, 250));
      if ((await list()).length) throw new Error("MediaMTX 路径尚未清空");
    }
    return;
  }

  throw new Error(`不支持的 outbox 类型：${item.kind}`);
}

export async function reconcileRtcParticipants(
  livekit: Required<Pick<LiveKitRoomAdmin, "listParticipants" | "listRooms">> &
    Pick<LiveKitRoomAdmin, "removeParticipant">,
  validate: (roomId: string, identities: string[]) => Promise<string[]>,
): Promise<number> {
  let removed = 0;
  const rooms = await livekit.listRooms();
  for (const room of rooms) {
    if (!room.name.startsWith("voice:")) continue;
    const roomName = room.name;
    const parsedRoomId = z
      .string()
      .uuid()
      .safeParse(roomName.slice("voice:".length));
    const participants = await livekit.listParticipants(roomName);
    const identities = [
      ...new Set(participants.map((participant) => participant.identity)),
    ];
    for (let index = 0; index < identities.length; index += 100) {
      const batch = identities.slice(index, index + 100);
      // Validate AFTER enumeration, never kick a newly acquired lease using an old snapshot.
      const invalid = parsedRoomId.success
        ? await validate(parsedRoomId.data, batch)
        : batch;
      for (const identity of invalid) {
        if (!batch.includes(identity))
          throw new Error("RTC 校验返回未请求的 identity");
        try {
          await livekit.removeParticipant(roomName, identity);
          removed += 1;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (
            !/participant.+(?:does not exist|not found)|not found/i.test(
              message,
            )
          )
            throw error;
        }
      }
    }
  }
  return removed;
}
