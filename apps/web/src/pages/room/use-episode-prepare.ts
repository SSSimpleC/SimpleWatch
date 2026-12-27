import { useQueryClient } from "@tanstack/react-query";
import type { ProgramQueue, ProgramQueueItem } from "@simplewatch/contracts";
import { useEffect, useRef, useState } from "react";
import { adminQueryKeys } from "../../admin-data.js";
import { ApiError } from "../../api.js";
import { confirmAction } from "../../components/ConfirmAction.js";
import {
  canPrepareEpisode,
  prepareEpisode,
  prepareEpisodePrompt,
  prepareEpisodeSuccess,
} from "../../program-prepare.js";
import { useSession } from "../../store.js";

type PreparationNotice = { id: string; message: string; failed: boolean };

// A cache request is independent of the playback command queue. It never waits
// for an upload or pauses the current source, even while streaming live.
export function useEpisodePrepare(
  roomId: string,
  enabled: boolean,
  guard: () => () => boolean,
) {
  const client = useQueryClient();
  const token = useRef<symbol | null>(null);
  const [preparingId, setPreparingId] = useState<string | null>(null);
  const [preparationNotice, setNotice] = useState<PreparationNotice | null>(
    null,
  );
  useEffect(() => {
    setPreparingId(null);
    setNotice(null);
    return () => {
      token.current = null;
    };
  }, [roomId, enabled]);

  useEffect(() => {
    if (!preparationNotice || preparationNotice.failed) return;
    const timer = window.setTimeout(() => setNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [preparationNotice]);

  async function request(
    queue: ProgramQueue | null | undefined,
    item: ProgramQueueItem,
  ) {
    if (
      !enabled ||
      token.current ||
      !queue ||
      queue.state !== "active" ||
      !canPrepareEpisode(item)
    )
      return;
    const stillHost = guard();
    if (!stillHost()) return;
    const operation = Symbol();
    const current = () => token.current === operation && stillHost();
    token.current = operation;
    const prompt = prepareEpisodePrompt(item);
    try {
      const yes = await confirmAction({
        title: prompt.title,
        message: prompt.description,
        confirm: prompt.confirm,
      });
      if (!yes || !current()) return;
      const session = useSession.getState();
      if (session.account?.role !== "host" || !session.adminCsrf) return;
      const latest = client.getQueryData<ProgramQueue | null>([
        ...adminQueryKeys.program,
        "room",
        roomId,
      ]);
      const target = latest?.items.find((entry) => entry.id === item.id);
      if (
        latest?.id !== queue.id ||
        latest.revision !== queue.revision ||
        !target ||
        target.catalogVersionId !== item.catalogVersionId ||
        target.pinned !== item.pinned ||
        target.playbackState !== item.playbackState ||
        !canPrepareEpisode(target)
      ) {
        setNotice({
          id: item.id,
          failed: true,
          message: "节目单已变化，请重新选择。",
        });
        return;
      }
      setPreparingId(item.id);
      setNotice(null);
      await prepareEpisode(latest, target, session.adminCsrf);
      if (!current()) return;
      setNotice({
        id: item.id,
        failed: false,
        message: prepareEpisodeSuccess(target),
      });
      await Promise.all(
        [
          adminQueryKeys.program,
          adminQueryKeys.edgeTransfers,
          adminQueryKeys.edgeCache,
          adminQueryKeys.edgeCatalog,
          adminQueryKeys.edgeSummary,
        ].map((queryKey) => client.invalidateQueries({ queryKey })),
      );
    } catch (error) {
      if (!current()) return;
      setNotice({
        id: item.id,
        failed: true,
        message:
          error instanceof ApiError
            ? error.message
            : "请求结果未确认，请刷新节目单查看。",
      });
      await client.invalidateQueries({ queryKey: adminQueryKeys.program });
    } finally {
      if (token.current === operation) {
        token.current = null;
        setPreparingId(null);
      }
    }
  }

  return { request, preparingId, preparationNotice };
}
