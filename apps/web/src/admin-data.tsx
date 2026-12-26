import {
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import type { EdgeAdminEvent } from "@simplewatch/contracts";
import { useLayoutEffect } from "react";

import { useSession } from "./store.js";

const adminRootKey = ["admin"] as const;

export const adminQueryKeys = {
  root: adminRootKey,
  activeRoom: [...adminRootKey, "active-room"] as const,
  media: [...adminRootKey, "media"] as const,
  program: [...adminRootKey, "program"] as const,
  edgeSummary: [...adminRootKey, "edge", "summary"] as const,
  edgeCatalog: [...adminRootKey, "edge", "catalog"] as const,
  edgeTransfers: [...adminRootKey, "edge", "transfers"] as const,
  edgeCache: [...adminRootKey, "edge", "cache"] as const,
};

export function isAdminQueryKey(queryKey: QueryKey): boolean {
  return queryKey[0] === adminRootKey[0];
}

export function purgeAdminQueries(queryClient: QueryClient): void {
  // Removal cancels the matching queries. Never remove by prefix again in a
  // .finally(): that could destroy the next account's already-mounted queries.
  queryClient.removeQueries({ queryKey: adminRootKey, exact: false });
}

/**
 * 正常 SSE 事件只刷新实际受影响的管理账本。断线时由页面以 root key
 * 做一次兜底全量刷新，避免常态事件让所有面板同步抖动。
 */
export function adminQueryKeysForEvent(
  type: EdgeAdminEvent["type"],
): readonly QueryKey[] {
  switch (type) {
    case "edge.agent.changed":
      return [adminQueryKeys.edgeSummary];
    case "edge.catalog.changed":
      return [adminQueryKeys.edgeCatalog, adminQueryKeys.edgeSummary];
    case "edge.transfer.changed":
      return [
        adminQueryKeys.edgeTransfers,
        adminQueryKeys.edgeCatalog,
        adminQueryKeys.program,
        adminQueryKeys.edgeSummary,
      ];
    case "edge.cache.changed":
      return [
        adminQueryKeys.edgeCache,
        adminQueryKeys.program,
        adminQueryKeys.media,
        adminQueryKeys.edgeSummary,
      ];
    case "program.queue.changed":
      return [adminQueryKeys.program];
    case "storage.changed":
      return [adminQueryKeys.edgeSummary];
  }
}

export function hasHostControls(
  accountRole: "host" | "viewer" | undefined,
  memberId: string | null,
  hostMemberId: string | undefined,
): boolean {
  return (
    accountRole === "host" &&
    Boolean(memberId) &&
    Boolean(hostMemberId) &&
    memberId === hostMemberId
  );
}

/**
 * 管理数据只允许跟随当前 Host 身份存活。账户退出、换号，或同一浏览器
 * 切换到 Viewer 后立即中止请求并清空缓存，避免 Edge 元数据留在内存中。
 */
export function observeAdminIdentity(queryClient: QueryClient) {
  // Flush at the store transition, before React can mount the new identity's
  // observers. A passive effect here would also drop their first responses.
  if (useSession.getState().account?.role !== "host")
    purgeAdminQueries(queryClient);
  return useSession.subscribe(({ account }, previous) => {
    if (
      account?.id !== previous.account?.id ||
      account?.role !== previous.account?.role
    )
      purgeAdminQueries(queryClient);
  });
}

export function AdminDataBoundary() {
  const queryClient = useQueryClient();
  useLayoutEffect(() => observeAdminIdentity(queryClient), [queryClient]);
  return null;
}
