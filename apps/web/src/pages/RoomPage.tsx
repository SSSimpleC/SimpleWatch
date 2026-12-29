import {
  useQuery,
  useQueryClient,
  type QueryFilters,
} from "@tanstack/react-query";
import type {
  EdgeTransfer,
  ProgramQueue,
  ProgramQueueItem,
  RoomCommandRequest,
  PlaybackStatus,
  PlaybackStatusSummary,
  RoomSignal,
} from "@simplewatch/contracts";
import {
  playbackStatusSummarySchema,
  roomCommandAppliedSchema,
  roomSnapshotSchema,
  roomSignalSchema,
} from "@simplewatch/contracts";
import {
  estimateClock,
  selectStableClockEstimate,
  type ClockEstimate,
} from "@simplewatch/sync";
import { v7 as uuidv7 } from "uuid";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
} from "react";
import { Link, useNavigate, useParams } from "react-router";

import {
  api,
  ApiError,
  openScreenRequest,
  readWithDeadline,
  type LiveStatus,
  type MediaItem,
  type RoomSnapshot,
} from "../api.js";
import { adminQueryKeys, hasHostControls } from "../admin-data.js";
import { decideProgramTrack, replaceRetryTimer } from "../live-program.js";
import {
  LiveStatsSampler,
  liveDisplayChanged,
  type LiveViewerStats,
} from "../live-stats.js";
import {
  hasUndecodedHevc,
  hevcNotice,
  noVodPicture,
  type HevcFailure,
  liveSignalChange,
  reportCodec,
} from "../live-video.js";
import { LiveFreezeRecovery } from "../live-playback.js";
import { ProgramOutput } from "../program-output.js";
import {
  currentListeners,
  hostMotion,
  livePlaybackFields,
} from "../live-report.js";
import { declaredHevc, receiverReport } from "../live-receiver.js";
import {
  changePlayout,
  supportsPlayout,
  smoothTargetMs,
  type Playout,
} from "../live-playout.js";
import { LiveFrameClock } from "../live-frame-clock.js";
import { RoomCommandQueue } from "../room-command-queue.js";
import {
  MonotonicServerClock,
  targetAt,
  VodPlaybackController,
  type VodStatus,
  type VodMediaEvent,
} from "../vod-controller.js";
import { liveBadge, mediaErrorMessage, vodPhaseLabel } from "../player-ui.js";
import { PLAYER_BUILD, usePlayerBuild } from "../player-build.js";
import {
  browserReportStorage,
  serializePlayerReport,
} from "../player-report.js";
import {
  allowsVodControl,
  DiagnosticsWriteGate,
  playbackComparisonLabel,
  vodSyncSummary,
  type PlaybackComparison,
} from "../vod-diagnostics.js";
export { classifyViewerHealth, type LiveViewerStats } from "../live-stats.js";
import { averageBitrateMbps, isHighLoadVod } from "../media-performance.js";
import {
  programOutputVolume,
  subscribeAudioPreferenceResets,
  withParticipantVolume,
} from "../preferences.js";
import { useAudioPreferences } from "../use-audio-preferences.js";
import { usePlayerChannel, useVoiceChannel } from "../VoiceChannel.js";
import { channelSessionPath } from "../channel-access.js";
import { MembershipButton } from "../components/ChannelDock.js";
import {
  requestShareCredential,
  type ScreeningBootstrap,
} from "../voice-credentials.js";
import { VoicePanel, ShareStop } from "../components/VoicePanel.js";
import { BackgroundCall } from "./room/BackgroundCall.js";
import { StudioReturn } from "./room/StudioReturn.js";
import { releaseStudioTransfer } from "./admin/studio-transfer.js";
import { sinkWarning } from "../voice/output-device.js";
import { Brand, FilmLeader, Icon } from "../components/Prism.js";
import { Projector } from "../components/Projector.js";
import { confirmAction } from "../components/ConfirmAction.js";
import {
  AudienceMonitor,
  LiveDirector,
  livePickerLabel,
  PublishControls,
  sourceIssue,
} from "./room/LiveDirector.js";
import { useObsCredentials } from "./room/use-obs-credentials.js";
import { LiveSources } from "./room/LiveSources.js";
import { ViewerReadiness } from "./room/ViewerReadiness.js";
import { AudienceSeats } from "./room/AudienceSeats.js";
import { useScreenChrome } from "./room/use-screen-chrome.js";
import {
  isProgramInPictureInPicture,
  observePictureInPicture,
} from "./room/picture-in-picture.js";
import { TransportWake } from "./room/transport-wake.js";
import { ProgramControls } from "./room/ProgramControls.js";
import { requestInSeat } from "./room/seat-request.js";
import type { RoomCaptionChoice } from "./room/subtitle-selection.js";
import { isSteadyVodWait, VodBuffering } from "./room/VodBuffering.js";
import "./room/screening-room.css";
import { SourceSwitch, FilmPicker } from "./room/SourceSwitch.js";
import "./room/host-switch.css";
import "./room/side-stage.css";
import "./room/immersive.css";
import { currentSessionGeneration } from "../session-generation.js";
import {
  buildPlaybackProgress,
  buildProgramActivationCommand,
  currentProgramItem,
  departureCoverageRatio,
  formatMediaTime,
  indexProgramTransfers,
  needsProgramTransfers,
  nextProgramItem,
  nextPlaybackSequence,
  PendingProgramCommands,
  shouldLoadHostProgram,
  type DepartureDecision,
  type PendingProgramActivation,
} from "../room-program.js";
import { useRoomContinuity } from "../room-continuity.js";
import { useSession } from "../store.js";
import { DepartureDecisionDialog } from "./room/DepartureDecisionDialog.js";
import { HostProgramQueue } from "./room/HostProgramQueue.js";
import { FilmSelect } from "./room/FilmSelect.js";
import { LibraryStart, type LibraryStartState } from "./room/LibraryStart.js";
import { EpisodeEnd } from "./room/EpisodeEnd.js";
import { bindPipPlayback } from "./room/pip-playback.js";
import { useEpisodePrepare } from "./room/use-episode-prepare.js";

type LivePlaybackPhase = "idle" | "connecting" | "playing" | "paused" | "error";
const stalledNotice = "画面已停，自动恢复次数已用完。请点击「重新连接」。";

export function liveCloseCopy(source: LiveStatus["sourceType"]) {
  if (source === "tab")
    return {
      confirm: "网页直播将停止，所有人离开放映室。语音通话继续。",
      unconfirmed: "关房尚未确认。请在放映控制检查房间状态。",
    };
  const stopObs =
    source === "obs"
      ? "请在 OBS 中停止推流。"
      : "如使用 OBS，请在 OBS 中停止推流。";
  return {
    confirm: "本场直播将结束，语音通话继续。" + stopObs,
    unconfirmed: "关房尚未确认。" + stopObs + "请在放映控制检查房间状态。",
  };
}

type SeatsProps = Omit<
  ComponentProps<typeof AudienceSeats>,
  | "online"
  | "voice"
  | "diagnostics"
  | "onAccountVolumeChange"
  | "onRemoveVoice"
  | "share"
>;
function RoomPeople(props: SeatsProps) {
  const { voice, dock } = useVoiceChannel();
  return (
    <AudienceSeats
      {...props}
      share={dock.panel.share}
      online={dock.online}
      onAccountVolumeChange={dock.onParticipantVolumeChange}
      onRemoveVoice={dock.onRemoveVoice}
      voice={voice.state}
      diagnostics={voice.diagnostics}
    />
  );
}
function RoomShareStop() {
  const { dock } = useVoiceChannel();
  return <ShareStop controls={dock.panel.share} />;
}
function RoomVoiceControls({ immersive }: { immersive: boolean }) {
  const { dock } = useVoiceChannel();
  return dock.joined ? (
    <VoicePanel
      {...dock.panel}
      channel={<MembershipButton {...dock} />}
      immersive={immersive}
    />
  ) : (
    <div className="voice-panel channel-rejoin">
      <MembershipButton {...dock} />
    </div>
  );
}
function CompactCount({ fallback }: { fallback: number }) {
  const { dock } = useVoiceChannel();
  return <span>{dock.online.length || fallback}</span>;
}
export function RoomPage() {
  const { roomId = "" } = useParams();
  const navigate = useNavigate();
  const call = useRoomContinuity();
  const away = call?.away === true;
  const awayRef = useRef(away);
  awayRef.current = away;
  const dropCall = useRef(call?.drop);
  dropCall.current = call?.drop;
  const retainedForPipOnly = useRef(false);
  const [picking, setPicking] = useState(false);
  const pickerOnReturn = useRef(false);
  const [obsGuide, setObsGuide] = useState(false);
  const [sharing, setSharing] = useState(false);
  const queryClient = useQueryClient();
  const {
    account,
    setAccount,
    adminCsrf,
    roomCsrf,
    setRoomCsrf,
    memberId,
    setMemberId,
  } = useSession();
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [joined, setJoined] = useState(false);
  const captionsForSeat = useRef<RoomCaptionChoice | undefined>(undefined);
  const [entryAttempt, setEntryAttempt] = useState(0);
  const [seatStamp, setSeatStamp] = useState<string | null>(null);
  const [mayRetryEntry, setMayRetryEntry] = useState(false);
  const [error, setError] = useState("");
  const [liveNotice, setLiveNotice] = useState("");
  const [liveStalled, setLiveStalled] = useState(false);
  const latestPlayerBuild = usePlayerBuild();
  const [reportCopyState, setReportCopyState] = useState("");
  const [reportText, setReportText] = useState("");
  // Deliberately page-local: no URL flag, storage preference or server setting.
  const [playbackComparison, setPlaybackComparison] =
    useState<PlaybackComparison>("normal");
  const playbackComparisonRef = useRef<PlaybackComparison>("normal");
  const [connected, setConnected] = useState(false);
  const [reclaimingSync, setReclaimingSync] = useState(false);
  const [compactAudience, setCompactAudience] = useState(false);
  const socketRef = useRef<WebSocket | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // In system PiP the document can be hidden while the viewer is watching.
  // Never rely on a render-time visibility snapshot inside timers or WS callbacks.
  function watching() {
    return !document.hidden || isProgramInPictureInPicture(videoRef.current);
  }
  function seesPageFrames() {
    return (
      !document.hidden &&
      !awayRef.current &&
      !isProgramInPictureInPicture(videoRef.current)
    );
  }
  const presentationChanged = useRef<(() => void) | null>(null);
  const screenRef = useRef<HTMLElement | null>(null);
  const liveReaderRef = useRef<{
    close(): void;
    getPeerConnection(): RTCPeerConnection | null;
  } | null>(null);
  const liveStreamRef = useRef<MediaStream | null>(null);
  const liveTracksRef = useRef(new Map<"audio" | "video", MediaStreamTrack>());
  const playoutIntent = useRef<Playout>("auto");
  const [playout, setPlayout] = useState<Playout | null>(null);
  const [playoutFailed, setPlayoutFailed] = useState(false);
  const [separateSound, setSeparateSound] = useState(false);
  const [soundRouteFailed, setSoundRouteFailed] = useState(false);
  const soundTurn = useRef(0);
  const liveReaderGenerationRef = useRef(0);
  const liveRetryTimerRef = useRef(0);
  const rejectedLiveTracksRef = useRef(0);
  const liveSamplerRef = useRef(new LiveStatsSampler());
  const liveRecoveryRef = useRef(new LiveFreezeRecovery());
  const liveConnectingRef = useRef(false);
  const liveRetryBlockedRef = useRef<
    "permission" | "budget" | "refresh" | "hevc" | null
  >(null);
  const liveRefreshAfter = useRef<number | null>(null);
  const liveHasFrameRef = useRef(false);
  const stalledNoticeSent = useRef(false);
  const liveStateRef = useRef<LivePlaybackPhase>("idle");
  const inspectorRef = useRef<HTMLDetailsElement | null>(null);
  const lastLiveStoreAt = useRef(-Infinity);
  const liveStatsRef = useRef<LiveViewerStats | null>(null);
  const liveSampleAtRef = useRef(-Infinity);
  const latestLiveSource = useRef<LiveStatus | undefined>(undefined);
  const pendingFreezesRef = useRef<number | null>(null);
  const firstFrameTimer = useRef(0);
  const hevcProblem = useRef<HevcFailure>("hevc-offer");
  const undecodedWindows = useRef(0);
  const vodPlayStart = useRef<number | null>(null);
  const [missingVodVideo, setMissingVodVideo] = useState(false);
  const liveAccessRequest = useRef<AbortController | null>(null);
  const liveClockRef = useRef(new LiveFrameClock());
  const frameRef = useRef<{
    mediaTime: number;
    presentedFrames: number;
  } | null>(null);
  const frameGenerationRef = useRef(0);
  const frameObservedAtMsRef = useRef<number | null>(null);
  const frameCancelRef = useRef<(() => void) | null>(null);
  const frameModeRef = useRef<RoomSnapshot["mode"] | null>(null);
  const roomIdRef = useRef(roomId);
  const roomGenerationRef = useRef(0);
  const socketGenerationRef = useRef(0);
  const refreshRequestRef = useRef<string | null>(null);
  const unsentEnd = useRef<{
    roomId: string;
    mediaId: string;
    revision: number;
  } | null>(null);
  const refreshTimerRef = useRef(0);
  const mountedRef = useRef(true);
  const serverClockRef = useRef(
    new MonotonicServerClock(() => performance.now(), Date.now()),
  );
  const vodControllerRef = useRef<VodPlaybackController | null>(null);
  const [transportWake] = useState(
    () =>
      new TransportWake(
        () => serverClockRef.current.serverNowMs(),
        () => {
          const current = latestSnapshotRef.current;
          if (
            mountedRef.current &&
            programEnabledRef.current &&
            allowsVodControl(playbackComparisonRef.current) &&
            current?.roomId === roomIdRef.current &&
            current.mode === "vod" &&
            current.media &&
            current.media.id === videoRef.current?.dataset.mediaId
          ) {
            // Hidden tabs must still honour an already scheduled room pause.
            // The controller's invisible branch never starts or seeks media.
            if (!watching()) vodControllerRef.current?.setVisible(false);
            vodControllerRef.current?.tick();
          }
        },
      ),
  );
  const vodStatusRef = useRef<VodStatus | null>(null);
  const lastVodUiRef = useRef(0);
  const commandQueueRef = useRef<RoomCommandQueue | null>(null);
  const traceRef = useRef<Array<Record<string, string | number | null>>>([]);
  const traceDirtyRef = useRef(false);
  const traceWriteGateRef = useRef(new DiagnosticsWriteGate());
  const diagnosticsWriteGateRef = useRef(new DiagnosticsWriteGate());
  const vodEffectsRef = useRef({
    seekWrites: 0,
    rateWrites: 0,
    explicitSeeks: 0,
    automaticSeeks: 0,
    alignmentSeeks: 0,
    lastAction: null as string | null,
  });
  const stallCountRef = useRef(0);
  const seekGestureRef = useRef<{
    pointerId: number;
    start: number;
    width: number;
    duration: number;
  } | null>(null);
  const seekDraftRef = useRef<number | null>(null);
  const pendingSeekRef = useRef<{
    commandId: string;
    revision?: number;
  } | null>(null);
  const clockOffsetMsRef = useRef<number | null>(null);
  const clockSamplesRef = useRef<ClockEstimate[]>([]);
  const clockBurstTimersRef = useRef<number[]>([]);
  const closingRoomRef = useRef(false);
  const [closingRoom, setClosingRoom] = useState(false);
  const latestSnapshotRef = useRef<RoomSnapshot | null>(null);
  const latestProgramRef = useRef<ProgramQueue | null | undefined>(undefined);
  const latestIsHostRef = useRef(false);
  const programEnabledRef = useRef(false);
  const [programEnabled, setProgramEnabled] = useState(false);
  const [viewerPaused, setViewerPaused] = useState(false);
  const viewerPausedRef = useRef(false);
  const pipActionRef = useRef<(action: "play" | "pause") => void>(() => {});
  const [programBlocked, setProgramBlocked] = useState(false);
  const [programOutput] = useState(() => new ProgramOutput(setProgramBlocked));
  const [playheadSec, setPlayheadSec] = useState(0);
  const [bufferedAheadSec, setBufferedAheadSec] = useState(0);
  const [syncDeltaMs, setSyncDeltaMs] = useState<number | null>(null);
  const [clockRttMs, setClockRttMs] = useState<number | null>(null);
  const [syncFailed, setSyncFailed] = useState(false);
  const [vodStatus, setVodStatus] = useState<VodStatus | null>(null);
  const [commandState, setCommandState] = useState("");
  const [pendingCommandCount, setPendingCommandCount] = useState(0);
  const [playbackReports, setPlaybackReports] =
    useState<PlaybackStatusSummary | null>(null);
  const [signals, setSignals] = useState<
    ReadonlyMap<string, RoomSignal["quality"]>
  >(new Map());
  const [seekDraftSec, setSeekDraftSec] = useState<number | null>(null);
  const [pendingSeekSec, setPendingSeekSec] = useState<number | null>(null);
  const [liveProgramState, setLiveProgramState] =
    useState<LivePlaybackPhase>("idle");
  const [liveRetry, setLiveRetry] = useState(0);
  const [liveStats, setLiveStats] = useState<LiveViewerStats | null>(null);
  const { preferences, setPreferences } = useAudioPreferences(
    account?.id ?? null,
  );
  const [transientVoiceVolumes, setTransientVoiceVolumes] = useState<
    Record<string, number>
  >({});
  const present =
    joined &&
    !!memberId &&
    snapshot?.roomId === roomId &&
    snapshot.status === "active" &&
    snapshot.members.some((entry) => entry.id === memberId);
  const channel = usePlayerChannel(joined && !away);
  const { embedded } = channel;
  const shareReminder = channel.sharing
    ? "频道声音共享不会停止，请单独停止。"
    : "";
  const voiceState = channel.connection;
  const routeWarning = sinkWarning[channel.sink ?? "default"];
  const interruptedAudio =
    voiceState === "connected" &&
    (channel.output === "interrupted" || channel.output === "failed");
  const hearingSuspended = Boolean(routeWarning) || interruptedAudio;
  const anyoneSpeaking = channel.talking;
  // Keyed video and control elements are replaced on a new film. The local
  // mix belongs to the listener, not the current media or the WHEP reader.
  const programMix = useRef({
    level: programOutputVolume(preferences, anyoneSpeaking),
    priming: false,
  });
  const tabPublisher = useRef<{ stop(): void } | null>(null);
  const keepRoom = present && !closingRoom;
  const retain = call?.retain;
  // Mark only a live, already mounted seat. Browser Back and Forward can
  // move to a tool page without ever clicking one of our links.
  useLayoutEffect(() => {
    if (away) return;
    if (keepRoom) retain?.();
    else if (!isProgramInPictureInPicture(videoRef.current) || closingRoom)
      dropCall.current?.();
  }, [keepRoom, away, retain, closingRoom]);
  useLayoutEffect(() => {
    const release = call?.releaseRoom;
    if (!release || !away || !present) return;
    release.current = (id) => {
      if (id !== roomId) return;
      sendPlaybackProgress(false);
      stopRoomMedia();
    };
    return () => {
      release.current = null;
    };
  }, [call?.releaseRoom, away, present, roomId]);
  const pendingProgramCommandsRef = useRef(new PendingProgramCommands());
  const activationTriggerRef = useRef<HTMLElement | null>(null);
  const activationStillValid = useRef<(() => boolean) | null>(null);
  const progressSequenceRef = useRef(0);
  const firstSampleRef = useRef("");
  const [pendingProgramItemId, setPendingProgramItemId] = useState<
    string | null
  >(null);
  const [departurePrompt, setDeparturePrompt] = useState<{
    activation: PendingProgramActivation;
    coveredRatio: number | null;
  } | null>(null);
  useLayoutEffect(() => {
    if (away) {
      setDeparturePrompt(null);
      activationStillValid.current = null;
    }
  }, [away]);
  const isHost = hasHostControls(
    account?.role,
    memberId,
    snapshot?.hostMemberId,
  );
  useLayoutEffect(() => {
    const pick = call?.pickOnReturn;
    if (!present || !isHost || closingRoom) {
      pickerOnReturn.current = false;
      return;
    }
    if (!away) {
      if (pickerOnReturn.current) {
        pickerOnReturn.current = false;
        setPicking(true);
      }
      return;
    }
    if (!pick) return;
    pick.current = () => {
      if (!closingRoomRef.current && guardCurrentSeat()())
        pickerOnReturn.current = true;
    };
    return () => {
      pick.current = null;
    };
  }, [
    call?.pickOnReturn,
    away,
    present,
    roomId,
    memberId,
    isHost,
    closingRoom,
  ]);
  const {
    config: publishConfig,
    error: publishConfigError,
    retry: requestPublishConfig,
    rotate: rotatePublishConfig,
  } = useObsCredentials({
    enabled: present && isHost && snapshot?.mode === "live" && !closingRoom,
    roomId,
    memberId,
    adminCsrf,
    guardCurrentSeat: () => {
      const current = guardCurrentSeat();
      return () =>
        current() &&
        !closingRoomRef.current &&
        latestSnapshotRef.current?.mode === "live";
    },
  });
  const media = useQuery({
    queryKey: ["room-media", snapshot?.media?.id],
    queryFn: ({ signal }) =>
      api<MediaItem>(`/api/v1/media/${snapshot?.media?.id ?? ""}`, { signal }),
    enabled: Boolean(snapshot?.media?.id),
  });
  const library = useQuery({
    queryKey: adminQueryKeys.media,
    queryFn: ({ signal }) => api<MediaItem[]>("/api/v1/media", { signal }),
    // Start the first room read *after* subscribing. A just-scanned upload
    // may have finished between leaving the studio and opening this socket.
    enabled: isHost && Boolean(adminCsrf) && connected,
    staleTime: 0,
  });
  const hostProgramEnabled = shouldLoadHostProgram(isHost, adminCsrf);
  const episodePrep = useEpisodePrepare(
    roomId,
    hostProgramEnabled && !closingRoom,
    guardCurrentSeat,
  );
  const program = useQuery({
    // The same queue survives across rooms but its active item does not.
    // Never display the previous room's action while its new checkpoint loads.
    queryKey: [...adminQueryKeys.program, "room", roomId],
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<ProgramQueue | null>("/api/v1/admin/program", { signal }),
    enabled: hostProgramEnabled,
    refetchInterval: hostProgramEnabled ? 5000 : false,
  });
  const watchTransfers = useMemo(
    () => hostProgramEnabled && needsProgramTransfers(program.data),
    [hostProgramEnabled, program.data],
  );
  const edgeTransfers = useQuery({
    queryKey: adminQueryKeys.edgeTransfers,
    queryFn: ({ signal }) =>
      api<EdgeTransfer[]>("/api/v1/admin/edge/transfers", { signal }),
    enabled: watchTransfers,
    refetchInterval: watchTransfers ? 5000 : false,
  });
  const transferRows =
    watchTransfers && !edgeTransfers.isError ? edgeTransfers.data : undefined;
  const programTransfers = useMemo(
    () => indexProgramTransfers(transferRows),
    [transferRows],
  );
  const liveRevision = snapshot?.mode === "live" ? snapshot.revision : null;
  const liveStatus = useQuery({
    queryKey: ["live-status", roomId, liveRevision],
    queryFn: ({ signal }) =>
      readWithDeadline<LiveStatus>(
        `/api/v1/rooms/${roomId}/live/status`,
        5000,
        signal,
      ),
    enabled: joined && snapshot?.mode === "live",
    refetchIntervalInBackground: sharing || (!isHost && programEnabled),
    refetchInterval: (query) => (query.state.data?.draining ? 900 : 2000),
    retry: false,
  });
  // Failed polling says nothing about the current WebRTC stream. Don't reuse
  // stale counters or tear down an already working player on this evidence.
  const readerSignal = useRef<Pick<LiveStatus, "sourceType" | "videoCodec">>(
    {},
  );
  const receiverHint = useRef<ReturnType<typeof declaredHevc> | null>(null);
  const liveReading = liveStatus.isError ? undefined : liveStatus.data;
  // A credential conflict invalidates the cached source, not the viewer's
  // permission. Only the first successful status refresh can reopen the gate.
  const sourceConfirmed =
    liveRefreshAfter.current === null ||
    liveStatus.dataUpdatedAt > liveRefreshAfter.current;
  const liveIssue = sourceIssue(liveReading);
  const liveState = liveStatus.isError
    ? "unknown"
    : liveIssue
      ? "offline"
      : liveReading?.state;
  latestLiveSource.current = liveReading;
  const durationSec =
    snapshot?.media?.durationSec ?? (media.data?.durationMs ?? 0) / 1000;
  // Until the viewer joins there is no local playhead to report. Show the
  // room position without seeking, playing, or claiming a local SYNC sample.
  const roomPosition =
    !isHost &&
    !programEnabled &&
    snapshot?.mode === "vod" &&
    snapshot.transport &&
    playbackComparison !== "native"
      ? targetAt(
          snapshot.transport,
          serverClockRef.current.serverNowMs(),
          durationSec,
        )
      : playheadSec;
  const displayedPositionSec = clamp(
    seekDraftSec ?? pendingSeekSec ?? roomPosition,
    0,
    durationSec,
  );
  const hostControlsReady =
    isHost &&
    playbackComparison !== "native" &&
    connected &&
    !reclaimingSync &&
    !closingRoom &&
    snapshot?.capabilities?.commandAck === true &&
    !commandQueueRef.current?.getState().frozen;
  const bitrateMbps = averageBitrateMbps(media.data);
  const onlinePlaybackEndpoints =
    snapshot?.members.filter((member) => member.online).length ?? 0;
  const aggregateBitrateMbps = bitrateMbps * onlinePlaybackEndpoints;
  const highLoadVod = isHighLoadVod(media.data);
  const isVod = snapshot?.mode === "vod";
  const isLive = snapshot?.mode === "live";
  const { programMediaIds, queueChoices } = useMemo(() => {
    const items = program.data?.items ?? [];
    return {
      programMediaIds: new Set(
        items.flatMap((item) => (item.mediaId ? [item.mediaId] : [])),
      ),
      queueChoices: items.filter(
        (item) =>
          item.mediaId &&
          item.preparationState === "ready" &&
          item.playbackState !== "removed",
      ),
    };
  }, [program.data?.items]);
  const hiddenMediaId = isLive ? snapshot?.media?.id : undefined;
  const mediaChoices = useMemo(
    () =>
      program.isLoading
        ? undefined
        : library.data?.filter(
            (item) =>
              (item.state === "published" || item.state === "compatible") &&
              !item.inActiveProgram &&
              !programMediaIds.has(item.id) &&
              item.id !== hiddenMediaId,
          ),
    [program.isLoading, library.data, programMediaIds, hiddenMediaId],
  );
  const activeItem = useMemo(
    () => currentProgramItem(program.data, snapshot?.media?.id),
    [program.data, snapshot?.media?.id],
  );
  useEffect(() => {
    if (!isLive || !isHost || picking || away) setObsGuide(false);
  }, [isLive, isHost, picking, away]);
  const canWatch = isVod || (isLive && !isHost);
  const chromeCanHide =
    !hearingSuspended &&
    !syncFailed &&
    !programBlocked &&
    !error &&
    !liveStalled &&
    !closingRoom &&
    !reclaimingSync &&
    playbackComparison !== "native" &&
    !departurePrompt;
  const screen = useScreenChrome({
    roomId,
    screenRef,
    active: joined && canWatch && !away && !picking,
    paused: isVod
      ? snapshot?.transport?.state === "paused" || viewerPaused
      : liveProgramState === "paused",
    autoHide:
      chromeCanHide &&
      (isVod
        ? snapshot?.transport?.state === "paused" ||
          viewerPaused ||
          (programEnabled && vodStatus?.phase !== "autoplay-blocked")
        : liveProgramState === "playing" || liveProgramState === "paused"),
    canControl: hostControlsReady && isVod,
    keyToTalk: channel.joined && preferences.pushToTalk,
    onTogglePlayback: () => void toggleVodPlayback(),
    onSkip: (delta) => commitSeek(displayedPositionSec + delta),
  });

  roomIdRef.current = roomId;
  latestProgramRef.current = program.data;
  latestIsHostRef.current = isHost;
  programEnabledRef.current = programEnabled;

  useEffect(() => {
    mountedRef.current = true;
    roomGenerationRef.current += 1;
    latestSnapshotRef.current = null;
    unsentEnd.current = null;
    viewerPausedRef.current = false;
    setViewerPaused(false);
    vodControllerRef.current?.reset();
    commandQueueRef.current?.reset();
    liveRetryBlockedRef.current = null;
    liveRecoveryRef.current = new LiveFreezeRecovery();
    traceRef.current = [];
    traceDirtyRef.current = false;
    traceWriteGateRef.current = new DiagnosticsWriteGate();
    diagnosticsWriteGateRef.current = new DiagnosticsWriteGate();
    resetVodEffectCounters();
    playbackComparisonRef.current = "normal";
    setPlaybackComparison("normal");
    setJoined(false);
    setReclaimingSync(false);
    setMayRetryEntry(false);
    setTransientVoiceVolumes({});
    setSnapshot(null);
    setPicking(false);
    setObsGuide(false);
    setPlaybackReports(null);
    setSignals(new Map());
    setReportCopyState("");
    setReportText("");
    setCompactAudience(false);
    closingRoomRef.current = false;
    setClosingRoom(false);
    setError("");
    return () => {
      mountedRef.current = false;
      transportWake.clear();
      window.clearTimeout(refreshTimerRef.current);
      vodControllerRef.current?.reset();
      commandQueueRef.current?.reset();
    };
  }, [roomId]);

  useEffect(
    () => subscribeAudioPreferenceResets(() => setTransientVoiceVolumes({})),
    [],
  );

  useEffect(() => {
    let active = true;
    const generation = currentSessionGeneration();
    const request = openScreenRequest<ScreeningBootstrap>(
      `/api/v1/rooms/${roomId}/bootstrap`,
    );
    let cancelVoiceRestore: (() => void) | undefined;
    void request.response
      .then((bootstrap) => {
        if (!active || generation !== currentSessionGeneration()) return;
        setAccount(bootstrap.account);
        setRoomCsrf(bootstrap.csrfToken);
        setMemberId(bootstrap.memberId);
        setSeatStamp(bootstrap.seatStamp ?? null);
        acceptRoomSnapshot(bootstrap.snapshot);
        clockOffsetMsRef.current = bootstrap.snapshot.serverNowMs - Date.now();
        serverClockRef.current.calibrate(bootstrap.snapshot.serverNowMs);
        setJoined(true);
      })
      .catch((reason: unknown) => {
        if (!active || generation !== currentSessionGeneration()) return;
        // An expired screening link is not a logout. Recover only the
        // authenticated account, without allocating a new film seat.
        const needsAccount = () =>
          active &&
          generation === currentSessionGeneration() &&
          !useSession.getState().signedOut &&
          !useSession.getState().account;
        if (needsAccount()) {
          const restore =
            openScreenRequest<Pick<ScreeningBootstrap, "account">>(
              channelSessionPath,
            );
          cancelVoiceRestore = () => restore.cancel();
          void restore.response
            .then((value) => {
              if (value?.account && needsAccount()) setAccount(value.account);
            })
            .catch(() => undefined);
        }
        if (
          reason instanceof ApiError &&
          [400, 401, 403, 404, 410].includes(reason.status)
        ) {
          setError(
            reason.status === 401 || reason.status === 403
              ? "登录或席位已失效，请返回门厅确认。"
              : "这个放映室已关闭或不存在。",
          );
          return;
        }
        setMayRetryEntry(true);
        setError("暂时无法连接放映室，请检查网络后重试。");
      });
    return () => {
      active = false;
      request.cancel();
      cancelVoiceRestore?.();
    };
  }, [roomId, setAccount, setMemberId, setRoomCsrf, entryAttempt]);

  function applyProgramMix(video: HTMLVideoElement) {
    programOutput.apply(video, programMix.current);
  }

  useLayoutEffect(() => {
    const video = videoRef.current;
    return () => programOutput.release(video);
  }, [programOutput, joined, snapshot?.media?.id, snapshot?.mode]);

  useEffect(() => () => programOutput.dispose(), [programOutput, roomId]);

  useLayoutEffect(() => {
    const mix = programMix.current;
    mix.level = programOutputVolume(preferences, anyoneSpeaking);
    if (videoRef.current) applyProgramMix(videoRef.current);
  }, [
    account?.id,
    preferences.programVolume,
    preferences.autoDuck,
    preferences.duckPercent,
    anyoneSpeaking,
    joined,
    isHost,
    playbackComparison,
    snapshot?.media?.id,
    snapshot?.mode,
  ]);

  useEffect(() => {
    try {
      browserReportStorage()?.setItem(
        "simplewatch.room-state",
        JSON.stringify({
          roomId: roomId.slice(0, 8),
          connected,
          voiceState,
          revision: snapshot?.revision ?? null,
        }),
      );
    } catch {
      // A blocked or full store must never end playback or a voice call.
    }
  }, [connected, roomId, snapshot?.revision, voiceState]);

  useEffect(() => {
    progressSequenceRef.current = 0;
    firstSampleRef.current = "";
    pendingProgramCommandsRef.current.clear();
    setPendingProgramItemId(null);
    setDeparturePrompt(null);
  }, [roomId]);

  useEffect(() => {
    if (isHost) return;
    pendingProgramCommandsRef.current.clear();
    setPendingProgramItemId(null);
    setDeparturePrompt(null);
  }, [isHost]);

  useEffect(() => {
    if (!hostProgramEnabled) return;
    const timer = window.setInterval(() => {
      sendPlaybackProgress();
    }, 5000);
    const reportBeforeLeave = () => {
      sendPlaybackProgress();
    };
    const reportWhenHidden = () => {
      if (document.visibilityState === "hidden") sendPlaybackProgress();
    };
    addEventListener("pagehide", reportBeforeLeave);
    document.addEventListener("visibilitychange", reportWhenHidden);
    return () => {
      sendPlaybackProgress();
      window.clearInterval(timer);
      removeEventListener("pagehide", reportBeforeLeave);
      document.removeEventListener("visibilitychange", reportWhenHidden);
    };
  }, [hostProgramEnabled, roomId]);

  useEffect(() => {
    setSeekDraftSec(null);
    seekDraftRef.current = null;
    seekGestureRef.current = null;
    setPlayheadSec(0);
    setBufferedAheadSec(0);
    stallCountRef.current = 0;
  }, [snapshot?.media?.id, snapshot?.mode]);

  useEffect(() => {
    if (!joined) return;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    let disposed = false;
    let retryTimer = 0;
    let retryAttempt = 0;
    let missedSubtitleFor: string | undefined;
    let libraryTimer = 0;
    let metadataRequest = 0;

    const connect = () => {
      if (disposed) return;
      const generation = ++socketGenerationRef.current;
      const socket = new WebSocket(
        `${protocol}//${location.host}/api/v1/rooms/${roomId}/ws`,
        "simplewatch.v1",
      );
      socketRef.current = socket;
      let readingLibrary = false;
      let pendingLibrary = false;
      const refreshLibrary = () => {
        if (!latestIsHostRef.current || libraryTimer) return;
        if (readingLibrary) {
          pendingLibrary = true;
          return;
        }
        // Fold a batch of completed jobs into one read. An in-flight,
        // pre-notification first load must not win over the new list.
        libraryTimer = window.setTimeout(() => {
          libraryTimer = 0;
          const current = () =>
            !disposed &&
            latestIsHostRef.current &&
            socket === socketRef.current &&
            socket.readyState === WebSocket.OPEN &&
            generation === socketGenerationRef.current;
          if (!current()) return;
          const targets: QueryFilters[] = [
            { queryKey: adminQueryKeys.media, exact: true },
            {
              queryKey: [...adminQueryKeys.program, "room", roomId],
              exact: true,
            },
          ];
          readingLibrary = true;
          void Promise.all(
            targets.map(async (target) => {
              await queryClient.cancelQueries(target);
              if (current()) await queryClient.invalidateQueries(target);
            }),
          ).finally(() => {
            readingLibrary = false;
            if (current() && pendingLibrary) {
              pendingLibrary = false;
              refreshLibrary();
            }
          });
        }, 280);
      };
      const refreshSubtitles = async (id: string) => {
        const request = ++metadataRequest;
        const target = { queryKey: ["room-media", id], exact: true };
        // A first fetch with no cached data otherwise wins over an invalidation.
        await queryClient.cancelQueries(target);
        if (
          disposed ||
          socketRef.current !== socket ||
          generation !== socketGenerationRef.current ||
          request !== metadataRequest ||
          latestSnapshotRef.current?.media?.id !== id
        )
          return;
        await queryClient.invalidateQueries(target);
      };
      socket.addEventListener("open", () => {
        if (
          disposed ||
          socketRef.current !== socket ||
          generation !== socketGenerationRef.current
        )
          return;
        retryAttempt = 0;
        setConnected(true);
        refreshRoomSnapshot();
        scheduleClockBurst(socket);
      });
      socket.addEventListener("close", (event) => {
        if (
          disposed ||
          socketRef.current !== socket ||
          generation !== socketGenerationRef.current
        )
          return;
        setConnected(false);
        setReclaimingSync(true);
        setSignals(new Map());
        window.clearTimeout(refreshTimerRef.current);
        refreshRequestRef.current = null;
        if ([4001, 4003, 4010].includes(event.code)) {
          if (event.code !== 4010) releaseStudioTransfer();
          stopRoomMedia();
          if (awayRef.current) {
            dropCall.current?.();
            return;
          }
          // Room closure is final even if the HTTP acknowledgement is lost.
          if (
            event.code === 4010 &&
            closingRoomRef.current &&
            latestIsHostRef.current
          ) {
            void navigate("/admin", { replace: true });
            return;
          }
          setError(
            event.code === 4003
              ? "你已被主持人移出放映室"
              : event.code === 4010
                ? "放映室已关闭"
                : "你已退出放映室",
          );
          void navigate("/", { replace: true });
          return;
        }
        missedSubtitleFor = latestSnapshotRef.current?.media?.id;
        window.clearTimeout(libraryTimer);
        libraryTimer = 0;
        const delay = Math.min(15_000, 1000 * 2 ** retryAttempt);
        retryAttempt += 1;
        retryTimer = window.setTimeout(connect, delay);
      });
      socket.addEventListener("message", (event) => {
        if (
          disposed ||
          socketRef.current !== socket ||
          generation !== socketGenerationRef.current
        )
          return;
        let message: {
          type: string;
          payload: unknown;
          roomId?: string;
          replyTo?: string;
        };
        try {
          message = JSON.parse(String(event.data)) as typeof message;
        } catch {
          return;
        }
        if (message.type === "library.changed" && message.roomId === roomId) {
          refreshLibrary();
          return;
        }
        if (
          message.type === "media.subtitles.ready" &&
          message.roomId === roomId
        ) {
          const current = latestSnapshotRef.current;
          if (
            current?.mode === "vod" &&
            current.media &&
            message.payload &&
            typeof message.payload === "object" &&
            "mediaId" in message.payload &&
            message.payload.mediaId === current.media.id
          ) {
            void refreshSubtitles(current.media.id);
          }
          return;
        }
        if (message.type === "room.signal" && message.roomId === roomId) {
          const parsed = roomSignalSchema.safeParse(message.payload);
          if (!parsed.success) return;
          const { memberId: id, quality } = parsed.data;
          const roster = latestSnapshotRef.current?.members;
          if (!roster?.some((m) => m.id === id)) return;
          setSignals((before) => {
            const next = new Map<string, RoomSignal["quality"]>();
            for (const seat of roster) {
              const rating = seat.id === id ? quality : before.get(seat.id);
              if (rating && rating !== "unknown") next.set(seat.id, rating);
            }
            return next;
          });
          return;
        }
        if (
          message.type === "room.snapshot" ||
          message.type === "host.changed"
        ) {
          const parsed = roomSnapshotSchema.safeParse(message.payload);
          if (!parsed.success) return;
          const next = parsed.data;
          const authoritative =
            message.replyTo !== undefined &&
            message.replyTo === refreshRequestRef.current;
          if (authoritative) {
            window.clearTimeout(refreshTimerRef.current);
            refreshRequestRef.current = null;
          }
          // Consume this reply before accepting it: rejecting an old revision
          // can synchronously start a new refresh whose timer must survive.
          acceptRoomSnapshot(next, authoritative);
          if (authoritative && latestSnapshotRef.current === next) {
            if (
              missedSubtitleFor &&
              next.mode === "vod" &&
              next.media?.id === missedSubtitleFor
            )
              void refreshSubtitles(missedSubtitleFor);
            missedSubtitleFor = undefined;
          }
          if (clockOffsetMsRef.current === null)
            clockOffsetMsRef.current = next.serverNowMs - Date.now();
        }
        if (message.type === "room.command.applied") {
          const parsed = roomCommandAppliedSchema.safeParse(message.payload);
          if (!parsed.success || parsed.data.currentSnapshot.roomId !== roomId)
            return;
          const receipt = parsed.data;
          acceptRoomSnapshot(receipt.currentSnapshot);
          getCommandQueue().acknowledge(
            receipt.commandId,
            receipt.revision,
            receipt.currentSnapshot.revision,
          );
          recordPlayerEvent(
            "command-applied",
            receipt.commandId,
            receipt.revision,
          );
        }
        if (
          message.type === "playback.status.summary" &&
          latestIsHostRef.current
        ) {
          const parsed = playbackStatusSummarySchema.safeParse(message.payload);
          if (parsed.success) setPlaybackReports(parsed.data);
        }
        if (message.type === "clock.pong") {
          const pong = message.payload as {
            clientSentAtMs: number;
            serverReceivedAtMs: number;
            serverSentAtMs: number;
          };
          const estimate = estimateClock({
            ...pong,
            clientReceivedAtMs: Date.now(),
          });
          clockSamplesRef.current = [
            ...clockSamplesRef.current.slice(-6),
            estimate,
          ];
          const stable = selectStableClockEstimate(clockSamplesRef.current);
          if (stable) {
            clockOffsetMsRef.current = stable.offsetMs;
            serverClockRef.current.calibrate(Date.now() + stable.offsetMs);
            liveClockRef.current.calibrate(
              stable.roundTripMs,
              performance.now(),
            );
            transportWake.recalibrate();
            setClockRttMs(Math.round(stable.roundTripMs));
          }
        }
        if (message.type === "room.command.rejected") {
          const rejection = message.payload as {
            commandId?: string | null;
            code?: string;
            message?: string;
            details?: unknown;
          };
          const pending = pendingProgramCommandsRef.current.take(
            rejection.commandId,
          );
          if (rejection.commandId)
            getCommandQueue().reject(
              rejection.commandId,
              rejection.code ?? "command-rejected",
            );
          if (pending) {
            setPendingProgramItemId(null);
            if (
              rejection.code === "PROGRAM_DEPARTURE_DECISION_REQUIRED" &&
              !awayRef.current
            ) {
              setDeparturePrompt({
                activation: pending,
                coveredRatio: departureCoverageRatio(rejection.details),
              });
            } else {
              setError(rejection.message ?? "节目切换未生效");
              restoreActivationFocus();
            }
            void queryClient.invalidateQueries({
              queryKey: adminQueryKeys.program,
            });
          } else if (rejection.code !== "PLAYBACK_PROGRESS_STALE") {
            setError(rejection.message ?? "操作未生效，状态已刷新");
          }
        }
      });
    };

    connect();
    const calibrationTimer = window.setInterval(() => {
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN) scheduleClockBurst(socket, 3);
    }, 30_000);
    const recalibrate = () => {
      if (latestSnapshotRef.current?.mode === "live")
        liveClockRef.current.clear();
      if (
        latestSnapshotRef.current?.mode === "vod" &&
        allowsVodControl(playbackComparisonRef.current)
      )
        getVodController().setVisible(watching());
      if (!watching()) {
        if (latestSnapshotRef.current?.mode === "live") {
          clearLiveMeasurements();
          window.clearTimeout(firstFrameTimer.current);
        }
        liveRecoveryRef.current.shouldRecover({
          generation: liveReaderGenerationRef.current,
          atMs: performance.now(),
          foreground: false,
          enabled: programEnabledRef.current,
          started: liveHasFrameRef.current,
          videoBytesReceived: null,
          renderedFrames: null,
        });
        return;
      }
      if (liveStateRef.current === "connecting")
        watchForLiveFrame(liveReaderGenerationRef.current);
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN) {
        scheduleClockBurst(socket);
        refreshRoomSnapshot();
      }
    };
    document.addEventListener("visibilitychange", recalibrate);
    presentationChanged.current = recalibrate;
    addEventListener("online", recalibrate);
    return () => {
      disposed = true;
      window.clearTimeout(libraryTimer);
      window.clearTimeout(retryTimer);
      window.clearInterval(calibrationTimer);
      window.clearTimeout(refreshTimerRef.current);
      refreshRequestRef.current = null;
      clockBurstTimersRef.current.forEach(window.clearTimeout);
      clockBurstTimersRef.current = [];
      document.removeEventListener("visibilitychange", recalibrate);
      presentationChanged.current = null;
      removeEventListener("online", recalibrate);
      socketRef.current?.close(1000, "page leave");
      socketRef.current = null;
    };
  }, [joined, navigate, queryClient, roomId]);

  useEffect(() => {
    const video = videoRef.current;
    if (!away) retainedForPipOnly.current = false;
    const releaseDetached = () => {
      if (
        !awayRef.current ||
        !retainedForPipOnly.current ||
        isProgramInPictureInPicture(videoRef.current)
      )
        return false;
      retainedForPipOnly.current = false;
      sendPlaybackProgress(false);
      stopRoomMedia();
      dropCall.current?.();
      return true;
    };
    if (releaseDetached() || !joined || !canWatch || !video) return;
    return observePictureInPicture(video, () => {
      if (video === videoRef.current && !releaseDetached())
        presentationChanged.current?.();
    });
  }, [joined, canWatch, snapshot?.mode, snapshot?.media?.id, away]);

  useLayoutEffect(() => {
    pipActionRef.current = handlePipAction;
  });
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !joined || !canWatch || playbackComparison === "native")
      return;
    return bindPipPlayback(video, navigator.mediaSession, (action) =>
      pipActionRef.current(action),
    );
  }, [
    joined,
    canWatch,
    playbackComparison,
    snapshot?.mode,
    snapshot?.media?.id,
  ]);

  // ended fires once. If it happened while reclaiming the socket, wait for
  // the matching room revision before settling it. Never replay a seek.
  useEffect(() => {
    const end = unsentEnd.current;
    if (!end) return;
    const video = videoRef.current;
    if (
      !isHost ||
      !present ||
      !isVod ||
      playbackComparison === "native" ||
      closingRoom ||
      !programEnabled ||
      snapshot?.roomId !== end.roomId ||
      snapshot?.media?.id !== end.mediaId ||
      snapshot.revision !== end.revision ||
      snapshot.transport?.state !== "playing" ||
      !video?.ended ||
      video.dataset.mediaId !== end.mediaId
    ) {
      unsentEnd.current = null;
      return;
    }
    if (
      !hostControlsReady ||
      pendingSeekRef.current ||
      pendingCommandCount ||
      socketRef.current?.readyState !== WebSocket.OPEN ||
      latestSnapshotRef.current?.revision !== end.revision
    )
      return;
    unsentEnd.current = null;
    sendPlaybackProgress(false);
    command({ kind: "pause" });
  }, [
    snapshot,
    isHost,
    present,
    isVod,
    playbackComparison,
    closingRoom,
    programEnabled,
    hostControlsReady,
    pendingCommandCount,
    pendingSeekSec,
  ]);

  useEffect(() => {
    reconcileVod("snapshot");
  }, [
    durationSec,
    programEnabled,
    snapshot?.mode,
    snapshot?.revision,
    snapshot?.transport,
  ]);

  useEffect(() => {
    if (!joined) return;
    const timer = window.setInterval(() => {
      commandQueueRef.current?.tick();
      if (latestSnapshotRef.current?.mode === "vod") reconcileVod("periodic");
      persistPlayerTrace();
    }, 250);
    return () => window.clearInterval(timer);
  }, [joined, roomId]);

  useEffect(() => {
    startFrameObservation();
    return () => frameCancelRef.current?.();
  }, [joined, snapshot?.mode, snapshot?.media?.id, playbackComparison]);

  function startFrameObservation() {
    frameCancelRef.current?.();
    const video = videoRef.current;
    const generation = ++frameGenerationRef.current;
    const current = latestSnapshotRef.current;
    const mode = current?.mode;
    const mediaId = current?.media?.id;
    const readerGeneration = liveReaderGenerationRef.current;
    const sourceObject = video?.srcObject;
    frameModeRef.current = mode ?? null;
    frameRef.current = null;
    frameObservedAtMsRef.current = null;
    liveHasFrameRef.current = false;
    if (
      !video ||
      typeof video.requestVideoFrameCallback !== "function" ||
      (mode === "live" && !sourceObject)
    )
      return;
    let handle = 0;
    let cancelled = false;
    const frame: VideoFrameRequestCallback = (_now, metadata) => {
      if (
        cancelled ||
        generation !== frameGenerationRef.current ||
        video !== videoRef.current ||
        latestSnapshotRef.current?.mode !== mode ||
        latestSnapshotRef.current?.media?.id !== mediaId ||
        (mode === "live" &&
          (readerGeneration !== liveReaderGenerationRef.current ||
            video.srcObject !== sourceObject))
      )
        return;
      frameRef.current = {
        mediaTime: metadata.mediaTime,
        presentedFrames: metadata.presentedFrames,
      };
      frameObservedAtMsRef.current = performance.now();
      if (
        latestSnapshotRef.current?.mode === "vod" &&
        playbackComparisonRef.current !== "native"
      )
        getVodController().notifyMediaEvent("frame", frameRef.current);
      if (latestSnapshotRef.current?.mode === "live") {
        liveClockRef.current.observe(
          metadata.rtpTimestamp,
          metadata.expectedDisplayTime,
          _now,
          metadata.presentedFrames,
          metadata.receiveTime,
        );
        if (!liveHasFrameRef.current)
          window.clearTimeout(firstFrameTimer.current);
        liveHasFrameRef.current = true;
        if (stalledNoticeSent.current) {
          stalledNoticeSent.current = false;
          setLiveStalled(false);
          setLiveNotice((notice) => (notice === stalledNotice ? "" : notice));
        }
        if (liveStateRef.current !== "playing" && !video.paused) {
          liveStateRef.current = "playing";
          setLiveNotice("");
          setLiveProgramState("playing");
        }
      }
      handle = video.requestVideoFrameCallback(frame);
    };
    handle = video.requestVideoFrameCallback(frame);
    frameCancelRef.current = () => {
      cancelled = true;
      video.cancelVideoFrameCallback?.(handle);
    };
  }

  useEffect(() => {
    if (!joined) return;
    const timer = window.setInterval(() => sendPlaybackStatus(), 2000);
    return () => window.clearInterval(timer);
  }, [joined, roomId]);

  useEffect(() => {
    if (snapshot?.mode !== "live" || isHost || !programEnabled) return;
    // A setInterval tick a fraction early would miss the 1 s sampler gate.
    let timer: number;
    const update = () => {
      timer = window.setTimeout(update, 1005);
      void collectLiveStats();
    };
    update();
    return () => window.clearTimeout(timer);
  }, [isHost, programEnabled, snapshot?.mode]);

  useEffect(() => {
    // Re-entering live is a different programme even if the room and OBS
    // key are unchanged. Never reuse a failed reader or a cached "online".
    liveRetryBlockedRef.current = null;
    liveRecoveryRef.current = new LiveFreezeRecovery();
    readerSignal.current = {};
    receiverHint.current = null;
    return () => closeLiveProgram();
  }, [roomId, liveRevision, isHost]);

  useEffect(() => {
    if (liveRevision === null || isHost) return;
    if (liveReading && liveState === "online" && sourceConfirmed) {
      const { signal, replace } = liveSignalChange(
        readerSignal.current,
        liveReading,
      );
      readerSignal.current = signal;
      if (replace) {
        closeLiveProgram();
        if (
          liveRetryBlockedRef.current !== "permission" &&
          liveRetryBlockedRef.current !== "refresh"
        ) {
          liveRetryBlockedRef.current = null;
          liveRecoveryRef.current = new LiveFreezeRecovery();
        }
      }
    }
    if (!programEnabled || liveState !== "online") {
      if (liveState === "offline") closeLiveProgram();
      return;
    }
    if (liveRetryBlockedRef.current) {
      if (liveStateRef.current !== "error") {
        liveStateRef.current = "error";
        setLiveProgramState("error");
        setLiveNotice(
          liveRetryBlockedRef.current === "permission"
            ? "直播访问权限已失效，请返回门厅确认当前设备席位"
            : liveRetryBlockedRef.current === "hevc"
              ? hevcNotice(hevcProblem.current)
              : "信号已恢复，请点击「观看直播」",
        );
      }
      return;
    }
    if (
      sourceConfirmed &&
      !liveReaderRef.current &&
      !liveConnectingRef.current &&
      !liveRetryBlockedRef.current &&
      !liveRetryTimerRef.current
    )
      void enableLiveProgram();
  }, [
    isHost,
    liveRetry,
    liveRevision,
    sourceConfirmed,
    liveState,
    liveReading?.sourceType,
    liveReading?.videoCodec,
    programEnabled,
    snapshot?.mode,
  ]);

  function commandContext(current = latestSnapshotRef.current) {
    return {
      roomId: roomIdRef.current,
      mediaId: current?.mode === "vod" ? (current.media?.id ?? null) : null,
      generation: roomGenerationRef.current,
    };
  }

  function recordPlayerEvent(
    event: string,
    commandId?: string,
    revision?: number,
    details: Record<string, string | number | null> = {},
  ) {
    const current = latestSnapshotRef.current;
    traceRef.current = [
      ...traceRef.current.slice(-119),
      {
        event,
        serverAtMs: Math.round(serverClockRef.current.serverNowMs()),
        commandId: commandId ?? current?.cause?.commandId ?? null,
        revision: revision ?? current?.revision ?? null,
        mediaId: current?.media?.id ?? null,
        positionSec: finiteSeconds(videoRef.current?.currentTime),
        targetSec: vodStatusRef.current?.targetSec ?? null,
        presentedTimeSec: frameRef.current?.mediaTime ?? null,
        connectionGeneration: socketGenerationRef.current,
        ...(current?.mode === "vod"
          ? {
              comparisonMode: playbackComparisonRef.current,
              playbackRate: videoRef.current?.playbackRate ?? null,
              bufferedAheadSec: videoRef.current
                ? round(bufferedAhead(videoRef.current), 2)
                : null,
              readyState: videoRef.current?.readyState ?? null,
              presentedFrames: frameRef.current?.presentedFrames ?? null,
              frameAgeMs:
                frameObservedAtMsRef.current === null
                  ? null
                  : Math.round(
                      performance.now() - frameObservedAtMsRef.current,
                    ),
            }
          : {}),
        ...details,
      },
    ];
    traceDirtyRef.current = true;
    persistPlayerTrace();
  }

  function persistPlayerTrace() {
    if (!traceDirtyRef.current) return;
    if (
      latestSnapshotRef.current?.mode === "vod" &&
      !traceWriteGateRef.current.shouldWrite(performance.now())
    )
      return;
    try {
      sessionStorage.setItem(
        "simplewatch.playback-trace",
        JSON.stringify(traceRef.current),
      );
      traceDirtyRef.current = false;
    } catch {
      /* Diagnostics must not prevent playback when storage is unavailable. */
    }
  }

  function resetVodEffectCounters() {
    vodEffectsRef.current = {
      seekWrites: 0,
      rateWrites: 0,
      explicitSeeks: 0,
      automaticSeeks: 0,
      alignmentSeeks: 0,
      lastAction: null,
    };
  }

  function getCommandQueue(): RoomCommandQueue {
    commandQueueRef.current ??= new RoomCommandQueue({
      nowMs: () => performance.now(),
      serverNowMs: serverClockRef.current.serverNowMs,
      createId: () => uuidv7(),
      send: (request, context) => {
        const socket = socketRef.current;
        if (
          socket?.readyState !== WebSocket.OPEN ||
          context.roomId !== roomIdRef.current ||
          context.generation !== roomGenerationRef.current
        )
          return false;
        recordPlayerEvent(
          "command-submitted",
          request.commandId,
          request.expectedRevision,
        );
        socket.send(
          JSON.stringify(envelope(context.roomId, "room.command", request)),
        );
        return true;
      },
      onRefresh: () => refreshRoomSnapshot(),
      onChange: () => {
        if (!mountedRef.current) return;
        const state = commandQueueRef.current?.getState();
        setPendingCommandCount(state?.pendingIds.length ?? 0);
        if (state?.frozen)
          setCommandState("正在获取权威状态；未发送操作已取消");
        else if (state?.pendingIds.length)
          setCommandState(`等待服务器确认（${state.pendingIds.length}）`);
      },
      onResult: (result) => {
        if (!mountedRef.current) return;
        recordPlayerEvent(`command-${result.outcome}`, result.commandId);
        if (pendingSeekRef.current?.commandId === result.commandId) {
          if (
            result.outcome === "applied" &&
            result.executionRevision !== undefined
          )
            pendingSeekRef.current.revision = result.executionRevision;
          else {
            pendingSeekRef.current = null;
            setPendingSeekSec(null);
          }
        }
        if (result.outcome === "unknown")
          setError(
            "操作结果暂不确定，未发送操作已取消；正在获取最新状态，请勿重复提交",
          );
        if (result.outcome === "applied")
          setCommandState(
            commandQueueRef.current?.getState().frozen
              ? "原操作已确认，仍在等待最新权威状态；未发送操作已取消"
              : "服务器已确认；各观看端正在协调画面",
          );
        if (result.outcome === "rejected")
          setCommandState("操作未被接受，正在刷新状态");
        if (result.outcome === "unknown" || result.outcome === "cancelled") {
          if (pendingProgramCommandsRef.current.take(result.commandId))
            setPendingProgramItemId(null);
        }
      },
    });
    return commandQueueRef.current;
  }

  function refreshRoomSnapshot() {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return;
    const request = envelope(roomIdRef.current, "room.hello", {
      playbackStatus: latestIsHostRef.current,
      roomSignals: true,
    });
    refreshRequestRef.current = request.id;
    window.clearTimeout(refreshTimerRef.current);
    socket.send(JSON.stringify(request));
    refreshTimerRef.current = window.setTimeout(() => {
      if (
        socketRef.current === socket &&
        refreshRequestRef.current === request.id
      ) {
        recordPlayerEvent("snapshot-refresh-timeout");
        socket.close(4000, "state refresh timeout");
      }
    }, 5000);
  }

  function acceptRoomSnapshot(next: RoomSnapshot, authoritative = false) {
    if (next.roomId !== roomIdRef.current || !mountedRef.current) return;
    const previous = latestSnapshotRef.current;
    if (
      previous &&
      previous.roomId === next.roomId &&
      next.revision < previous.revision
    ) {
      recordPlayerEvent(
        "stale-snapshot-ignored",
        next.cause?.commandId,
        next.revision,
      );
      if (authoritative) refreshRoomSnapshot();
      return;
    }
    if (authoritative) setReclaimingSync(false);
    if (
      previous?.mode !== next.mode ||
      previous?.media?.id !== next.media?.id
    ) {
      frameCancelRef.current?.();
      frameGenerationRef.current += 1;
      frameRef.current = null;
      frameObservedAtMsRef.current = null;
      resetVodEffectCounters();
      vodPlayStart.current = null;
      setMissingVodVideo(false);
      transportWake.clear();
      vodControllerRef.current?.reset();
      seekDraftRef.current = null;
      seekGestureRef.current = null;
      setSeekDraftSec(null);
      pendingSeekRef.current = null;
      setPendingSeekSec(null);
    }
    if (
      previous &&
      (previous.mode !== next.mode || previous.media?.id !== next.media?.id)
    ) {
      setPicking(false);
      if (latestIsHostRef.current && !awayRef.current)
        window.scrollTo({ top: 0, behavior: "instant" });
    }
    latestSnapshotRef.current = next;
    setSnapshot(next);
    recordPlayerEvent(
      authoritative ? "authoritative-snapshot" : "snapshot-received",
      next.cause?.commandId,
      next.revision,
    );
    const resolvedProgram =
      pendingProgramCommandsRef.current.resolveSnapshot(next);
    if (resolvedProgram) {
      setPendingProgramItemId(null);
      setDeparturePrompt(null);
    }
    if (
      latestIsHostRef.current &&
      (resolvedProgram ||
        (previous &&
          next.revision > previous.revision &&
          (next.mode !== previous.mode ||
            next.media?.id !== previous.media?.id ||
            next.cause?.kind === "select-vod" ||
            next.cause?.kind === "activate-queue-item" ||
            (next.cause?.kind === "play" &&
              next.transport?.positionSec === 0))))
    ) {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.program }),
        queryClient.invalidateQueries({
          queryKey: adminQueryKeys.edgeTransfers,
        }),
      ]);
    }
    const queue = getCommandQueue();
    queue.setContext(commandContext(next), next.revision);
    if (authoritative) {
      queue.acceptAuthoritativeSnapshot(commandContext(next), next.revision);
      if (queue.getPendingIds().length === 0) setCommandState("最新状态已恢复");
    }
    if (next.mode !== "vod") vodControllerRef.current?.reset();
  }

  function getVodController(): VodPlaybackController {
    vodControllerRef.current ??= new VodPlaybackController({
      comparisonMode:
        playbackComparisonRef.current === "host-only" ? "host-only" : "normal",
      clock: serverClockRef.current,
      onAction: (action) => {
        const effects = vodEffectsRef.current;
        effects.lastAction = `${action.kind}:${action.reason}`;
        if (action.kind === "seek") {
          if (action.reason === "explicit") effects.explicitSeeks += 1;
          if (action.reason === "automatic") effects.automaticSeeks += 1;
          if (action.reason === "alignment") effects.alignmentSeeks += 1;
        }
        recordPlayerEvent("controller-action", undefined, undefined, {
          actionKind: action.kind,
          actionReason: action.reason,
          actionAtMs: action.atMs,
          requestedTargetSec: action.targetSec ?? null,
          requestedRate: action.rate ?? null,
        });
      },
      media: {
        read: () => {
          const video = videoRef.current;
          return {
            currentTime: video?.currentTime ?? 0,
            duration: video?.duration ?? Number.NaN,
            readyState: video?.readyState ?? 0,
            seeking: video?.seeking ?? false,
            paused: video?.paused ?? true,
            playbackRate: video?.playbackRate ?? 1,
            bufferedAheadSec: video ? bufferedAhead(video) : 0,
            frameEvidenceSupported: Boolean(
              video && typeof video.requestVideoFrameCallback === "function",
            ),
            ...(frameRef.current ? { frame: frameRef.current } : {}),
          };
        },
        seek: (seconds) => {
          const video = videoRef.current;
          if (!video) throw new Error("video-element-unavailable");
          vodEffectsRef.current.seekWrites += 1;
          recordPlayerEvent("seek-requested", undefined, undefined, {
            requestedTargetSec: seconds,
          });
          video.currentTime = seconds;
        },
        setPlaybackRate: (rate) => {
          const video = videoRef.current;
          if (!video) return;
          vodEffectsRef.current.rateWrites += 1;
          recordPlayerEvent("rate-requested", undefined, undefined, {
            previousRate: video.playbackRate,
            requestedRate: rate,
          });
          video.playbackRate = rate;
        },
        play: () => videoRef.current?.play(),
        pause: () => videoRef.current?.pause(),
        setPrimingMuted: (muted) => {
          programMix.current.priming = muted;
          if (videoRef.current) applyProgramMix(videoRef.current);
        },
      },
      onStatus: (status) => {
        const previous = vodStatusRef.current;
        vodStatusRef.current = status;
        if (!mountedRef.current) return;
        const pendingSeek = pendingSeekRef.current;
        const current = latestSnapshotRef.current;
        if (
          pendingSeek?.revision !== undefined &&
          current?.transport &&
          status.mediaId === current.media?.id &&
          status.activeRevision !== null &&
          status.activeRevision >= pendingSeek.revision &&
          serverClockRef.current.serverNowMs() >=
            current.transport.anchoredAtServerMs &&
          (status.phase === "playing" || status.phase === "paused") &&
          status.frameEvidence !== "pending"
        ) {
          pendingSeekRef.current = null;
          setPendingSeekSec(null);
        }
        const changed =
          status.phase !== previous?.phase ||
          status.intentId !== previous?.intentId ||
          status.frameEvidence !== previous?.frameEvidence;
        // Establish a baseline immediately, not five seconds into short
        // episodes. Never bridge an explicit seek with a watched interval.
        if (
          latestIsHostRef.current &&
          current?.mode === "vod" &&
          status.activeRevision === current.revision &&
          status.mediaId === current.media?.id &&
          status.phase === "playing" &&
          status.frameEvidence !== "pending" &&
          !videoRef.current?.paused &&
          !videoRef.current?.ended
        ) {
          const key = current.roomId + ":" + current.revision;
          if (firstSampleRef.current !== key && sendPlaybackProgress(true))
            firstSampleRef.current = key;
        }
        if (changed)
          recordPlayerEvent(`vod-${status.phase}-${status.frameEvidence}`);
        if (!changed && performance.now() - lastVodUiRef.current < 250) return;
        lastVodUiRef.current = performance.now();
        setVodStatus(status);
        setSyncDeltaMs(
          status.driftSec === null ? null : Math.round(status.driftSec * 1000),
        );
        setSyncFailed(status.phase === "error");
        setPlayheadSec(videoRef.current?.currentTime ?? 0);
      },
    });
    return vodControllerRef.current;
  }

  function sendPlaybackStatus() {
    if (
      latestSnapshotRef.current?.mode === "vod" &&
      playbackComparisonRef.current === "native"
    )
      return;
    const current = latestSnapshotRef.current;
    const socket = socketRef.current;
    const video = videoRef.current;
    if (
      !current?.capabilities?.playbackStatus ||
      !video ||
      (current.mode !== "vod" && current.mode !== "live") ||
      socket?.readyState !== WebSocket.OPEN
    )
      return;
    if (current.mode === "live" && (!watching() || latestIsHostRef.current))
      return;
    const phase = vodStatusRef.current?.phase;
    const state: PlaybackStatus["state"] =
      current.mode === "live"
        ? !programEnabledRef.current || liveStateRef.current === "paused"
          ? "user-action-required"
          : liveStateRef.current === "playing"
            ? "playing"
            : liveStateRef.current === "error"
              ? "error"
              : "reconnecting"
        : phase === "disabled" || phase === "autoplay-blocked"
          ? "user-action-required"
          : phase === "preparing" || !phase
            ? "waiting-metadata"
            : phase;
    const payload: PlaybackStatus = {
      mode: current.mode,
      mediaId: current.media?.id ?? null,
      state,
      positionSec: finiteSeconds(video.currentTime),
      targetSec:
        current.mode === "vod"
          ? (vodStatusRef.current?.targetSec ?? null)
          : null,
      revision: current.revision,
      readyState: video.readyState,
      videoFrames:
        current.mode === "live" && !seesPageFrames()
          ? null
          : (frameRef.current?.presentedFrames ?? null),
      ...(current.mode === "live"
        ? livePlaybackFields(
            liveStatsRef.current,
            performance.now() - liveSampleAtRef.current,
            state === "playing",
            pendingFreezesRef.current,
            current.capabilities.livePipeline === true,
          )
        : { fps: null }),
    };
    if (current.mode === "live" && current.capabilities.liveReceiver === true) {
      receiverHint.current ??= declaredHevc();
      payload.liveReceiver = receiverReport(
        receiverHint.current,
        payload,
        latestLiveSource.current?.state === "online"
          ? readerSignal.current.videoCodec
          : undefined,
        liveStatsRef.current?.videoCodec,
        liveRetryBlockedRef.current === "hevc",
      );
    }
    if (payload.liveStats && !seesPageFrames()) {
      payload.fps = null;
      payload.liveStats.freezes = null;
    } else if (payload.liveStats && state === "playing") {
      if (
        current.capabilities.liveMotion &&
        payload.fps != null &&
        payload.fps > 0
      ) {
        const motion = hostMotion(liveStatsRef.current?.motion);
        if (motion) payload.liveMotion = motion;
      }
      Object.assign(
        payload.liveStats,
        liveClockRef.current.report(
          performance.now(),
          serverClockRef.current.serverNowMs(),
        ),
      );
    }
    socket.send(
      JSON.stringify(envelope(roomIdRef.current, "playback.status", payload)),
    );
    pendingFreezesRef.current = null;
  }

  function command(
    commandPayload: RoomCommandRequest["command"],
  ): string | null {
    const current = latestSnapshotRef.current;
    if (
      !current ||
      socketRef.current?.readyState !== WebSocket.OPEN ||
      !latestIsHostRef.current
    ) {
      if (latestIsHostRef.current)
        setError("控制连接尚未就绪，操作未发送；请等待连接恢复后重试");
      return null;
    }
    if (!current.capabilities?.commandAck) {
      setError("当前服务器尚不支持可靠控制确认，请确认前后端版本并刷新页面");
      return null;
    }
    const queue = getCommandQueue();
    queue.setContext(commandContext(current), current.revision);
    const id = queue.enqueue(commandPayload);
    if (!id) setError("正在恢复权威状态，请稍后重新操作");
    return id;
  }

  function samplePlaybackProgress(playingOverride?: boolean) {
    const current = latestSnapshotRef.current;
    const video = videoRef.current;
    if (
      playbackComparisonRef.current !== "normal" ||
      current?.mode !== "vod" ||
      !latestIsHostRef.current ||
      !currentProgramItem(latestProgramRef.current, current.media?.id) ||
      !video ||
      !video.dataset.mediaId ||
      video.dataset.mediaId !== current.media?.id ||
      video.readyState < 1 ||
      video.seeking ||
      !Number.isFinite(video.currentTime) ||
      vodStatusRef.current?.activeRevision !== current.revision ||
      // Before the first valid frame don't overwrite a resumed position with 0.
      (!programEnabledRef.current && !video.ended) ||
      (video.currentTime === 0 && (current.transport?.positionSec ?? 0) > 1)
    )
      return null;
    const sequence = nextPlaybackSequence(
      roomId,
      progressSequenceRef.current,
      browserReportStorage(),
    );
    const progress = buildPlaybackProgress({
      isHost: true,
      queue: latestProgramRef.current,
      snapshot: current,
      sequence,
      positionSec: video.currentTime,
      sampledAtClientMs: Date.now(),
      playingOverride:
        playingOverride ??
        (current.transport?.state === "playing" &&
          !video.paused &&
          !video.ended),
    });
    if (progress) progressSequenceRef.current = sequence;
    return progress;
  }

  function sendPlaybackProgress(playingOverride?: boolean): boolean {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN || closingRoomRef.current)
      return false;
    const progress = samplePlaybackProgress(playingOverride);
    if (!progress) return false;
    socket.send(
      JSON.stringify(envelope(roomId, "playback.progress", progress)),
    );
    return true;
  }

  const sourceReady =
    hostControlsReady &&
    present &&
    !closingRoom &&
    pendingCommandCount === 0 &&
    !departurePrompt &&
    !pendingProgramItemId;
  function showStage() {
    setPicking(false);
    window.scrollTo({ top: 0, behavior: "instant" });
  }
  function openPicker() {
    if (picking) {
      showStage();
      return;
    }
    if (screen.theater) screen.toggleTheater();
    if (screen.fullscreen) void screen.toggleFullscreen();
    void library.refetch();
    void program.refetch();
    if (isLive && snapshot?.media) void media.refetch();
    setPicking(true);
    window.scrollTo({ top: 0, behavior: "instant" });
  }
  function canChangeSource() {
    const queue = commandQueueRef.current?.getState();
    return (
      sourceReady &&
      !awayRef.current &&
      !closingRoomRef.current &&
      !queue?.frozen &&
      !queue?.pendingIds.length &&
      latestSnapshotRef.current?.revision === snapshot?.revision &&
      socketRef.current?.readyState === WebSocket.OPEN &&
      guardCurrentSeat()()
    );
  }
  function switchToLive() {
    if (isLive) {
      showStage();
      return;
    }
    if (!canChangeSource()) return;
    if (isVod) sendPlaybackProgress(false);
    setError("");
    command({ kind: "select-live" });
  }

  function guardProgramSource() {
    const current = guardCurrentSeat();
    const tab = tabPublisher.current;
    const { sourceType, state } = latestLiveSource.current ?? {};
    const revision = latestSnapshotRef.current?.revision;
    return () =>
      current() &&
      latestSnapshotRef.current?.revision === revision &&
      (!isLive ||
        (tabPublisher.current === tab &&
          latestLiveSource.current?.sourceType === sourceType &&
          latestLiveSource.current?.state === state));
  }

  async function changeProgram(action: () => void, standby = false) {
    if (!canChangeSource()) return;
    const stillValid = guardProgramSource();
    const live = latestLiveSource.current;
    const tab = tabPublisher.current;
    if (
      isLive &&
      (tab ||
        sharing ||
        live?.sourceType ||
        live?.state !== "offline" ||
        Date.now() - liveStatus.dataUpdatedAt > 5000)
    ) {
      const accepted = await confirmAction({
        title: standby ? "退出直播，回到待机？" : "离开直播并切换影片？",
        message:
          (tab || sharing || live?.sourceType === "tab"
            ? "网页直播会停止，语音通话继续。"
            : live?.sourceType === "obs" || live?.state === "online"
              ? "服务器会断开本场推流，语音通话继续。"
              : "继续会结束本场直播，服务器将断开推流。") + shareReminder,
        confirm: standby ? "回到待机" : "切换影片",
      });
      if (!accepted) return;
      if (!stillValid() || !canChangeSource()) {
        setError("直播来源已变更，请重新确认。");
        return;
      }
    }
    setError("");
    action();
  }
  function preparePlay() {
    if (programEnabledRef.current) return;
    programOutput.unlock();
    channel.enableAudio();
    programEnabledRef.current = true;
    setProgramEnabled(true);
  }
  function chooseFilm(mediaId: string, trigger: HTMLElement, playNow = false) {
    if (!mediaId) return;
    void changeProgram(() => {
      const current = latestSnapshotRef.current;
      if (!current) return;
      activationTriggerRef.current = trigger;
      activationStillValid.current = guardProgramSource();
      if (isVod) sendPlaybackProgress();
      sendProgramActivation(
        {
          programQueueId: null,
          programItemId: null,
          mediaId,
          playNow,
          expectedRoomRevision: current.revision,
          displayName:
            library.data?.find((item) => item.id === mediaId)?.displayName ??
            "云端影片",
        },
        undefined,
      );
    });
  }

  function activateProgramItem(
    item: ProgramQueueItem,
    trigger: HTMLElement,
    playNow = false,
    restart = false,
  ): void {
    const currentProgram = latestProgramRef.current;
    const currentSnapshot = latestSnapshotRef.current;
    if (
      !hostControlsReady ||
      playbackComparisonRef.current === "native" ||
      !currentProgram ||
      !currentSnapshot ||
      !item.mediaId ||
      item.preparationState !== "ready"
    ) {
      return;
    }
    if (
      currentSnapshot.mode === "live" &&
      item.mediaId === currentSnapshot.media?.id &&
      item.id === currentProgram.currentItemId &&
      item.playbackState === "current"
    ) {
      command({ kind: "restore-vod" });
      return;
    }
    activationTriggerRef.current = trigger;
    activationStillValid.current = guardProgramSource();
    sendPlaybackProgress();
    sendProgramActivation(
      {
        programQueueId: currentProgram.id,
        programItemId: item.id,
        mediaId: item.mediaId,
        displayName: item.displayName,
        expectedRoomRevision: currentSnapshot.revision,
        playNow,
        ...(item.playbackState === "incomplete" && item.watchCoverage
          ? restart || !item.watchCoverage.resumePositionSec
            ? { restartHistoryId: item.watchCoverage.historyId }
            : { resumeHistoryId: item.watchCoverage.historyId }
          : {}),
      },
      undefined,
    );
  }

  function sendProgramActivation(
    activation: PendingProgramActivation,
    decision: DepartureDecision | undefined,
  ): void {
    const currentSnapshot = latestSnapshotRef.current;
    if (!hostControlsReady || playbackComparisonRef.current === "native") {
      restoreActivationFocus();
      return;
    }
    if (activation.playNow) preparePlay();
    const commandId = command(
      activation.programItemId === null
        ? {
            kind: "select-vod",
            mediaId: activation.mediaId,
            ...(activation.playNow && { playNow: true }),
            departureDecision: decision ?? "prompt",
          }
        : {
            ...buildProgramActivationCommand(
              { id: activation.programQueueId },
              { id: activation.programItemId },
              decision,
            ),
            ...(activation.playNow && { playNow: true }),
            ...(activation.resumeHistoryId
              ? { resumeHistoryId: activation.resumeHistoryId }
              : {}),
            ...(activation.restartHistoryId
              ? { restartHistoryId: activation.restartHistoryId }
              : {}),
          },
    );
    if (!commandId || !currentSnapshot) {
      setError("同步连接尚未恢复，暂时不能切换节目");
      restoreActivationFocus();
      return;
    }
    pendingProgramCommandsRef.current.track(commandId, activation);
    setPendingProgramItemId(activation.programItemId);
    setError("");
  }

  function decideDeparture(decision: DepartureDecision): void {
    if (
      !departurePrompt ||
      !hostControlsReady ||
      pendingCommandCount ||
      commandQueueRef.current?.getState().frozen ||
      socketRef.current?.readyState !== WebSocket.OPEN
    )
      return;
    const activation = departurePrompt.activation;
    setDeparturePrompt(null);
    if (
      !activationStillValid.current?.() ||
      activation.expectedRoomRevision !== latestSnapshotRef.current?.revision ||
      awayRef.current ||
      closingRoomRef.current
    ) {
      setError("房间或节目已变化，请重新选片。");
      restoreActivationFocus();
      return;
    }
    sendPlaybackProgress(false);
    sendProgramActivation(activation, decision);
  }

  function cancelDeparture(): void {
    setDeparturePrompt(null);
  }

  function restoreActivationFocus(): void {
    window.requestAnimationFrame(() => activationTriggerRef.current?.focus());
  }

  function scheduleClockBurst(socket: WebSocket, sampleCount = 7) {
    if (sampleCount >= 7) clockSamplesRef.current = [];
    clockBurstTimersRef.current.forEach(window.clearTimeout);
    clockBurstTimersRef.current = Array.from(
      { length: sampleCount },
      (_, index) =>
        window.setTimeout(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          const clientSentAtMs = Date.now();
          socket.send(
            JSON.stringify(envelope(roomId, "clock.ping", { clientSentAtMs })),
          );
        }, index * 120),
    );
  }

  function reconcileVod(event: string) {
    const video = videoRef.current;
    const currentSnapshot = latestSnapshotRef.current;
    const transport = currentSnapshot?.transport;
    if (
      !video ||
      !transport ||
      !currentSnapshot.media ||
      currentSnapshot.mode !== "vod" ||
      video.dataset.mediaId !== currentSnapshot.media.id
    )
      return;
    const events: Record<string, VodMediaEvent> = {
      "loaded-metadata": "loadedmetadata",
      "loaded-data": "loadeddata",
      seeking: "seeking",
      seeked: "seeked",
      waiting: "waiting",
      playing: "playing",
      error: "error",
    };
    const mediaEvent = events[event];
    if (mediaEvent || event === "can-play")
      recordPlayerEvent(`media-${mediaEvent ?? "canplay"}`);
    if (!allowsVodControl(playbackComparisonRef.current)) {
      if (event !== "periodic") writeProgramDiagnostics(video, event);
      return;
    }
    const controller = getVodController();
    if (!watching()) controller.setVisible(false);
    if (!programEnabledRef.current) controller.setEnabled(false);
    // A repeated snapshot can run tick(). Mark waiting before that call, or
    // automatic correction could seek once before the recovery guard is set.
    if (mediaEvent === "waiting") controller.notifyMediaEvent("waiting");
    controller.acceptSnapshot({
      revision: currentSnapshot.revision,
      mediaId: currentSnapshot.media.id,
      transport,
      ...(currentSnapshot.cause
        ? {
            commandId: currentSnapshot.cause.commandId,
            commandKind: currentSnapshot.cause.kind,
          }
        : {}),
    });
    controller.setVisible(watching());
    controller.setEnabled(programEnabledRef.current);
    if (programEnabledRef.current)
      transportWake.schedule(transport.anchoredAtServerMs);
    if (mediaEvent && mediaEvent !== "waiting") {
      controller.notifyMediaEvent(mediaEvent);
    } else if (!mediaEvent) controller.tick();
    if (event !== "periodic") writeProgramDiagnostics(video, event);
  }

  function stopHevcPlayback(
    generation: number,
    reason: HevcFailure = "hevc-decode",
  ) {
    if (generation !== liveReaderGenerationRef.current) return;
    closeLiveProgram();
    if (viewerPausedRef.current || !programEnabledRef.current) return;
    liveRetryBlockedRef.current = "hevc";
    liveStateRef.current = "error";
    setLiveProgramState("error");
    hevcProblem.current = reason;
    setLiveNotice(hevcNotice(reason));
    recordPlayerEvent("live-" + reason);
  }

  function confirmLegacyLivePlayback(video: HTMLVideoElement) {
    if (
      typeof video.requestVideoFrameCallback === "function" ||
      video !== videoRef.current ||
      !video.srcObject ||
      video.srcObject !== liveStreamRef.current ||
      viewerPausedRef.current ||
      !programEnabledRef.current
    )
      return;
    // play() can resolve for audio alone. Without frame callbacks require
    // video data, but don't invent a presented frame count.
    if (
      readerSignal.current.videoCodec === "H265" &&
      (video.paused || !video.videoWidth || video.readyState < 2)
    )
      return;
    window.clearTimeout(firstFrameTimer.current);
    liveStateRef.current = "playing";
    setLiveNotice("");
    setLiveProgramState("playing");
  }

  function watchForLiveFrame(generation: number) {
    window.clearTimeout(firstFrameTimer.current);
    if (!watching()) return;
    firstFrameTimer.current = window.setTimeout(() => {
      if (
        generation !== liveReaderGenerationRef.current ||
        !watching() ||
        !programEnabledRef.current ||
        liveStateRef.current !== "connecting" ||
        latestSnapshotRef.current?.mode !== "live"
      )
        return;
      if (readerSignal.current.videoCodec === "H265" && liveReaderRef.current) {
        if (!seesPageFrames()) return;
        if (
          undecodedWindows.current >= 3 &&
          hasUndecodedHevc(
            liveStatsRef.current,
            performance.now() - liveSampleAtRef.current,
          ) &&
          !liveHasFrameRef.current &&
          !videoRef.current?.videoWidth
        ) {
          stopHevcPlayback(generation);
          return;
        }
      }
      scheduleLiveRetry("直播首帧等待超时，正在恢复连接");
    }, 12_000);
  }

  async function enableLiveProgram() {
    const current = latestSnapshotRef.current;
    if (
      !roomCsrf ||
      !mountedRef.current ||
      closingRoomRef.current ||
      !programEnabledRef.current ||
      viewerPausedRef.current ||
      current?.roomId !== roomId ||
      current.mode !== "live" ||
      current.revision !== liveRevision ||
      current.status !== "active" ||
      !sourceConfirmed ||
      liveReaderRef.current ||
      liveRetryTimerRef.current ||
      liveConnectingRef.current ||
      liveRetryBlockedRef.current ||
      latestIsHostRef.current
    )
      return;
    liveRefreshAfter.current = null;
    const generation = ++liveReaderGenerationRef.current;
    liveConnectingRef.current = true;
    liveStateRef.current = "connecting";
    setLiveProgramState("connecting");
    setLiveNotice("");
    const request = new AbortController();
    liveAccessRequest.current = request;
    watchForLiveFrame(generation);
    try {
      const valid = guardCurrentSeat();
      const credential = await requestInSeat<{ url: string; token: string }>(
        {
          account,
          roomId,
          memberId,
          stamp: seatStamp,
          accept: setRoomCsrf,
          current: () =>
            valid() &&
            generation === liveReaderGenerationRef.current &&
            !closingRoomRef.current &&
            !viewerPausedRef.current &&
            latestSnapshotRef.current?.mode === "live" &&
            latestSnapshotRef.current.revision === liveRevision,
        },
        { kind: "watch", revision: current.revision },
        useSession.getState().roomCsrf ?? roomCsrf,
        request.signal,
      );
      await import("../vendor/mediamtx-reader.js");
      if (generation !== liveReaderGenerationRef.current) return;
      const requireH265 = readerSignal.current.videoCodec === "H265";
      if (requireH265) watchForLiveFrame(generation);
      const reader = new window.MediaMTXWebRTCReader({
        url: credential.url,
        user: "",
        pass: "",
        token: credential.token,
        autoRetry: false,
        requireH265,
        onTrack: (event) => {
          if (generation !== liveReaderGenerationRef.current) {
            event.track.stop();
            return;
          }
          const video = videoRef.current;
          if (!video) return;
          const stream = liveStreamRef.current ?? new MediaStream();
          liveStreamRef.current = stream;
          const track = event.track;
          const kind = track.kind;
          if (kind !== "audio" && kind !== "video") {
            track.stop();
            return;
          }
          const existing = liveTracksRef.current.get(kind);
          const decision = decideProgramTrack(existing, track);
          if (decision === "same") return;
          if (decision === "reject-duplicate") {
            rejectedLiveTracksRef.current += 1;
            track.stop();
            writeProgramDiagnostics(video, "duplicate-live-track-rejected");
            return;
          }
          if (existing) stream.removeTrack(existing);
          liveTracksRef.current.set(kind, track);
          stream.addTrack(track);
          track.addEventListener(
            "ended",
            () => {
              if (
                generation !== liveReaderGenerationRef.current ||
                liveTracksRef.current.get(kind) !== track
              )
                return;
              liveTracksRef.current.delete(kind);
              if (latestSnapshotRef.current?.mode === "live")
                scheduleLiveRetry("直播轨道已结束，正在恢复连接");
            },
            { once: true },
          );
          const sourceChanged = video.srcObject !== stream;
          if (sourceChanged) {
            video.srcObject = stream;
            startFrameObservation();
          }
          applyProgramMix(video);
          writeProgramDiagnostics(video, "live-track-added");
          if (
            viewerPausedRef.current ||
            !programEnabledRef.current ||
            stream.getAudioTracks().length !== 1 ||
            stream.getVideoTracks().length !== 1
          )
            return;
          const peer = liveReaderRef.current?.getPeerConnection() ?? null;
          if (supportsPlayout(peer)) {
            const failed =
              playoutIntent.current === "smooth" &&
              !changePlayout(peer, "smooth");
            if (failed) playoutIntent.current = "auto";
            setPlayoutFailed(failed);
            setPlayout(playoutIntent.current);
          } else setPlayout(null);
          if (requireH265 && !liveHasFrameRef.current)
            watchForLiveFrame(generation);
          void video
            .play()
            .then(() => {
              if (
                generation !== liveReaderGenerationRef.current ||
                video !== videoRef.current
              )
                return;
              confirmLegacyLivePlayback(video);
            })
            .catch((reason: unknown) => {
              if (
                generation !== liveReaderGenerationRef.current ||
                video !== videoRef.current
              )
                return;
              if (
                requireH265 &&
                reason instanceof Error &&
                reason.name === "NotSupportedError"
              ) {
                stopHevcPlayback(generation);
                return;
              }
              liveStateRef.current = "error";
              setLiveProgramState("error");
              setLiveNotice(
                reason instanceof Error && reason.name === "NotSupportedError"
                  ? "当前设备无法播放直播编码；服务器不会转码"
                  : "浏览器未开始播放，请点击「观看直播」",
              );
            });
        },
        onError: (_error, reason) => {
          if (reason) return stopHevcPlayback(generation, reason);
          if (generation === liveReaderGenerationRef.current)
            scheduleLiveRetry("直播信号中断，正在恢复连接");
        },
      });
      if (generation === liveReaderGenerationRef.current)
        liveReaderRef.current = reader;
      else reader.close();
    } catch (readerError) {
      if (generation !== liveReaderGenerationRef.current) return;
      if (
        readerError instanceof ApiError &&
        readerError.status === 409 &&
        (readerError.code === "LIVE_DRAINING" ||
          readerError.code === "LIVE_SOURCE_PENDING")
      ) {
        // Polling can have returned to "online" before credentials are ready.
        // Identical query data does not re-run the reader effect on its own.
        scheduleLiveRetry(
          readerError.code === "LIVE_SOURCE_PENDING"
            ? "正在等待直播信号恢复"
            : "正在等待上一场直播断开",
          false,
          900,
        );
        if (!liveRetryBlockedRef.current) {
          liveRefreshAfter.current =
            queryClient.getQueryState(["live-status", roomId, liveRevision])
              ?.dataUpdatedAt ?? liveStatus.dataUpdatedAt;
          void liveStatus.refetch();
        }
        return;
      }
      if (
        readerError instanceof ApiError &&
        readerError.status === 401 &&
        readerError.code === "CSRF_INVALID"
      ) {
        closeLiveProgram();
        liveRetryBlockedRef.current = "refresh";
        liveStateRef.current = "error";
        setLiveProgramState("error");
        setLiveNotice("登录状态已更新，请点击「观看直播」");
      } else if (
        generation === liveReaderGenerationRef.current &&
        readerError instanceof ApiError &&
        ([401, 403].includes(readerError.status) ||
          readerError.code === "SESSION_CHANGED")
      ) {
        closeLiveProgram();
        liveRetryBlockedRef.current = "permission";
        liveStateRef.current = "error";
        setLiveProgramState("error");
        setLiveNotice("直播访问权限已失效，请返回门厅确认当前设备席位");
      } else if (generation === liveReaderGenerationRef.current)
        scheduleLiveRetry(
          readerError instanceof Error
            ? `直播连接失败，正在重试：${readerError.message}`
            : "直播连接失败，正在重试",
        );
    } finally {
      if (liveAccessRequest.current === request)
        liveAccessRequest.current = null;
      if (generation === liveReaderGenerationRef.current)
        liveConnectingRef.current = false;
    }
  }

  function scheduleLiveRetry(
    message: string,
    budgetConsumed = false,
    delayMs = 2000,
  ) {
    closeLiveProgram();
    if (viewerPausedRef.current || !programEnabledRef.current) return;
    const retry =
      budgetConsumed || liveRecoveryRef.current.requestRetry(performance.now());
    liveRetryBlockedRef.current = retry ? null : "budget";
    liveStateRef.current = "error";
    setLiveProgramState("error");
    setLiveNotice(
      retry ? message : "直播自动恢复已达到上限，请检查信号后手动重新连接",
    );
    recordPlayerEvent(retry ? "live-recovery" : "live-recovery-stopped");
    if (!retry) return;
    liveRetryTimerRef.current = replaceRetryTimer(
      liveRetryTimerRef.current,
      window.clearTimeout,
      window.setTimeout,
      () => {
        liveRetryTimerRef.current = 0;
        setLiveRetry((value) => value + 1);
      },
      delayMs,
    );
  }

  function clearLiveMeasurements() {
    undecodedWindows.current = 0;
    liveClockRef.current.clear();
    liveSampleAtRef.current = -Infinity;
    pendingFreezesRef.current = null;
    liveSamplerRef.current.reset();
    lastLiveStoreAt.current = -Infinity;
    liveStatsRef.current = null;
    setLiveStats(null);
  }

  function closeLiveProgram() {
    liveRefreshAfter.current = null;
    stalledNoticeSent.current = false;
    setLiveStalled(false);
    setLiveNotice("");
    liveAccessRequest.current?.abort();
    liveAccessRequest.current = null;
    window.clearTimeout(firstFrameTimer.current);
    if (frameModeRef.current === "live") {
      frameCancelRef.current?.();
      frameGenerationRef.current += 1;
      frameRef.current = null;
    }
    liveReaderGenerationRef.current += 1;
    liveConnectingRef.current = false;
    liveHasFrameRef.current = false;
    liveStateRef.current = "idle";
    window.clearTimeout(liveRetryTimerRef.current);
    liveRetryTimerRef.current = 0;
    liveReaderRef.current?.close();
    liveReaderRef.current = null;
    setPlayout(null);
    ++soundTurn.current;
    setSeparateSound(false);
    setSoundRouteFailed(false);
    setPlayoutFailed(false);
    liveStreamRef.current?.getTracks().forEach((track) => track.stop());
    liveStreamRef.current = null;
    liveTracksRef.current.clear();
    clearLiveMeasurements();
    if (videoRef.current?.srcObject) {
      programOutput.release(videoRef.current);
      videoRef.current.srcObject = null;
    }
    setLiveProgramState("idle");
  }

  function reportStalledPlayback() {
    // Keep the reader (including any working audio). Respect dismissal
    // until the next presented frame or reader replacement.
    if (stalledNoticeSent.current || liveStateRef.current !== "playing") return;
    stalledNoticeSent.current = true;
    setLiveStalled(true);
    setLiveNotice(stalledNotice);
  }

  async function selectSoundRoute(separate: boolean) {
    const video = videoRef.current;
    if (!video) return;
    const turn = ++soundTurn.current;
    setSoundRouteFailed(false);
    const ok = await programOutput.selectLiveOutput(video, separate);
    if (turn !== soundTurn.current || video !== videoRef.current) return;
    if (ok) setSeparateSound(separate);
    setSoundRouteFailed(!ok);
  }

  function selectPlayout(mode: Playout) {
    const peer = liveReaderRef.current?.getPeerConnection() ?? null;
    const ok = changePlayout(peer, mode);
    setPlayoutFailed(!ok);
    if (!ok) return;
    playoutIntent.current = mode;
    setPlayout(mode);
    liveClockRef.current.resetMotion();
    if (liveStatsRef.current) {
      liveStatsRef.current = {
        ...liveStatsRef.current,
        motion: null,
        cadence: null,
      };
      setLiveStats(liveStatsRef.current);
    }
  }

  async function collectLiveStats() {
    const peer = liveReaderRef.current?.getPeerConnection();
    const generation = liveReaderGenerationRef.current;
    if (!peer || latestSnapshotRef.current?.mode !== "live" || !watching())
      return;
    const sampleAt = performance.now();
    if (liveStatsRef.current && sampleAt - liveSampleAtRef.current > 3500)
      clearLiveMeasurements();
    const sample = await liveSamplerRef.current.sample(peer, {
      generation,
      atMs: sampleAt,
      cadence: liveClockRef.current,
      nativeSurface: !seesPageFrames(),
      renderedFrames: frameRef.current?.presentedFrames ?? null,
    });
    if (
      !sample ||
      generation !== liveReaderGenerationRef.current ||
      !mountedRef.current ||
      !watching()
    )
      return;
    if (performance.now() - sampleAt > 3500) return;
    liveSampleAtRef.current = sampleAt;
    if (sample.freezes !== null)
      pendingFreezesRef.current =
        (pendingFreezesRef.current ?? 0) + sample.freezes;
    const codecChanged = liveStatsRef.current?.videoCodec !== sample.videoCodec;
    const statusChanged = liveDisplayChanged(liveStatsRef.current, sample);
    liveStatsRef.current = sample;
    undecodedWindows.current =
      !liveHasFrameRef.current &&
      seesPageFrames() &&
      hasUndecodedHevc(sample, performance.now() - sampleAt)
        ? undecodedWindows.current + 1
        : 0;
    if (videoRef.current) {
      if (codecChanged)
        writeProgramDiagnostics(videoRef.current, "live-inbound-codec");
      if (
        liveStateRef.current === "connecting" &&
        readerSignal.current.videoCodec === "H265"
      )
        confirmLegacyLivePlayback(videoRef.current);
    }
    const inspecting = !!inspectorRef.current?.open;
    if (inspecting || statusChanged) setLiveStats(sample);
    else if (sampleAt - lastLiveStoreAt.current >= 2000) {
      setLiveStats((prev) =>
        Math.round(prev?.rttMs ?? 0) === Math.round(sample.rttMs ?? 0)
          ? prev
          : sample,
      );
    }
    if (statusChanged || sampleAt - lastLiveStoreAt.current >= 2000)
      try {
        lastLiveStoreAt.current = sampleAt;
        sessionStorage.setItem(
          "simplewatch.live-diagnostics",
          JSON.stringify({ updatedAt: new Date().toISOString(), ...sample }),
        );
      } catch {
        /* Optional diagnostics cannot interrupt a stream. */
      }
    const source = latestLiveSource.current;
    const disconnected = peer.connectionState === "disconnected";
    // A browser may keep delivering real audio/video to its native PiP
    // surface while throttling requestVideoFrameCallback in the hidden tab.
    // Do not tear down a working peer using a page-only rendering signal.
    const canAssessPlayback = seesPageFrames();
    if (
      liveRecoveryRef.current.shouldRecover(
        {
          generation,
          atMs: performance.now(),
          foreground: canAssessPlayback,
          enabled: programEnabledRef.current,
          // System PiP can pause the renderer while ICE still receives RTP.
          started:
            liveHasFrameRef.current && videoRef.current?.paused === false,
          videoBytesReceived: sample.videoBytesReceived,
          renderedFrames: frameRef.current?.presentedFrames ?? null,
          ...(disconnected && {
            disconnected: {
              canRejoin:
                canAssessPlayback &&
                !latestIsHostRef.current &&
                !liveRetryBlockedRef.current &&
                liveStateRef.current === "playing" &&
                navigator.onLine &&
                socketRef.current?.readyState === WebSocket.OPEN &&
                source?.state === "online" &&
                !source.draining &&
                source.sourceHealth === "good",
              sourceAgeMs: source
                ? serverClockRef.current.serverNowMs() -
                  Date.parse(source.checkedAt)
                : Infinity,
              videoMbps: sample.bitrateMbps,
              audioKbps: sample.audioKbps,
            },
          }),
        },
        reportStalledPlayback,
      )
    ) {
      scheduleLiveRetry(
        disconnected ? "直播连接中断，正在重连" : "直播画面停顿，正在重连",
        true,
        disconnected ? 0 : 300,
      );
      return;
    }
    if (
      liveRecoveryRef.current.shouldReturnToEdge(
        generation,
        performance.now(),
        sample,
        canAssessPlayback &&
          liveStateRef.current === "playing" &&
          programEnabledRef.current &&
          source?.state === "online" &&
          source.sourceHealth === "good" &&
          videoRef.current?.paused === false &&
          peer.connectionState === "connected",
      )
    ) {
      recordPlayerEvent("live-buffer-rejoin");
      scheduleLiveRetry("接收缓冲持续积压，正在回到实时画面", true, 100);
    }
  }

  function handlePipAction(action: "play" | "pause") {
    const video = videoRef.current;
    const current = latestSnapshotRef.current;
    if (
      !video ||
      closingRoomRef.current ||
      !current ||
      !guardCurrentSeat()() ||
      !isProgramInPictureInPicture(video) ||
      document.querySelector("dialog[open]")
    )
      return;
    if (current.mode === "live") {
      if (
        !isHost &&
        video.srcObject &&
        video.srcObject === liveStreamRef.current
      ) {
        if (action === "pause") {
          video.pause();
          updateLivePause(video, true);
        } else if (video.paused) void enableProgramSound();
      }
      return;
    }
    if (
      current.mode !== "vod" ||
      !current.media ||
      current.media.id !== video.dataset.mediaId ||
      !current.transport ||
      playbackComparisonRef.current === "native"
    )
      return;
    if (isHost) {
      if (
        !hostControlsReady ||
        !programEnabledRef.current ||
        !current.capabilities?.commandAck ||
        current.revision !== snapshot?.revision ||
        (current.transport.state === "playing") === (action === "play") ||
        getCommandQueue().getPendingIds().length
      )
        return;
      if (action === "pause") sendPlaybackProgress(false);
      command({ kind: action });
    } else if (action === "pause" && programEnabledRef.current) {
      viewerPausedRef.current = true;
      setViewerPaused(true);
      programEnabledRef.current = false;
      setProgramEnabled(false);
      getVodController().setEnabled(false);
      video.pause();
    } else if (action === "play" && viewerPausedRef.current) {
      void enableProgramSound();
    }
  }

  function updateLivePause(video: HTMLVideoElement, explicit = false) {
    if (
      video !== videoRef.current ||
      latestSnapshotRef.current?.mode !== "live" ||
      latestIsHostRef.current ||
      (!programEnabledRef.current && !viewerPausedRef.current) ||
      !video.srcObject ||
      video.srcObject !== liveStreamRef.current ||
      !liveReaderRef.current
    )
      return;
    if (
      video.paused &&
      (liveStateRef.current === "playing" ||
        (explicit && liveStateRef.current === "connecting"))
    ) {
      window.clearTimeout(firstFrameTimer.current);
      viewerPausedRef.current = true;
      setViewerPaused(true);
      programEnabledRef.current = false;
      setProgramEnabled(false);
      liveStateRef.current = "paused";
      setLiveProgramState("paused");
      clearLiveMeasurements();
      setLiveNotice("已在本机暂停，恢复后回到实时画面");
    } else if (!video.paused && liveStateRef.current === "paused") {
      viewerPausedRef.current = false;
      setViewerPaused(false);
      programEnabledRef.current = true;
      setProgramEnabled(true);
      liveStateRef.current = "playing";
      setLiveProgramState("playing");
      setLiveNotice("");
    }
  }

  async function enableProgramSound() {
    if (closingRoomRef.current) return;
    viewerPausedRef.current = false;
    setViewerPaused(false);
    programOutput.unlock();
    setLiveNotice("");
    // Unlock the independent voice graph within the same explicit gesture.
    // This never opens the microphone or changes the VOD timing controller.
    channel.enableAudio();
    programEnabledRef.current = true;
    setProgramEnabled(true);
    setError("");
    const video = videoRef.current;
    if (video) {
      applyProgramMix(video);
      if (
        latestSnapshotRef.current?.mode === "vod" &&
        playbackComparisonRef.current === "native"
      ) {
        try {
          await video.play();
        } catch {
          setError(
            "原生播放未成功，请使用视频原生播放按钮；如提示认证失败，请正常重新登录，不要关闭鉴权。",
          );
        }
      } else if (latestSnapshotRef.current?.mode === "vod") {
        reconcileVod("user-enable");
        getVodController().userPlay();
      } else if (
        latestSnapshotRef.current?.mode === "live" &&
        video.srcObject
      ) {
        // Invoke play in this gesture even when a Reader already exists.
        const generation = liveReaderGenerationRef.current;
        if (
          liveStateRef.current === "error" &&
          readerSignal.current.videoCodec === "H265"
        ) {
          liveStateRef.current = "connecting";
          setLiveProgramState("connecting");
          watchForLiveFrame(generation);
        }
        try {
          await video.play();
          if (generation === liveReaderGenerationRef.current)
            confirmLegacyLivePlayback(video);
        } catch (reason) {
          if (generation === liveReaderGenerationRef.current) {
            if (
              readerSignal.current.videoCodec === "H265" &&
              reason instanceof Error &&
              reason.name === "NotSupportedError"
            ) {
              stopHevcPlayback(generation);
              return;
            }
            liveStateRef.current = "error";
            setLiveProgramState("error");
            setError("请允许浏览器播放音视频，再点击「观看直播」");
          }
        }
        return;
      }
    }
    if (!isHost && snapshot?.mode === "live" && liveState === "online") {
      if (!video?.srcObject && liveStateRef.current === "error")
        reconnectLiveProgram();
      else await enableLiveProgram();
    }
  }

  async function toggleVodPlayback() {
    if (closingRoomRef.current) return;
    if (!isHost || getCommandQueue().getPendingIds().length > 0) return;
    if (!programEnabled) await enableProgramSound();
    const current = latestSnapshotRef.current;
    if (
      current?.mode !== "vod" ||
      !current.transport ||
      getCommandQueue().getPendingIds().length > 0
    )
      return;
    if (current.transport.state === "playing") {
      sendPlaybackProgress(false);
      if (videoRef.current?.ended) {
        command({ kind: "seek", positionSec: 0 });
        return;
      }
    }
    command({
      kind: current.transport.state === "playing" ? "pause" : "play",
    });
  }

  function cancelSeekGesture() {
    seekGestureRef.current = null;
    seekDraftRef.current = null;
    setSeekDraftSec(null);
  }

  // In WebKit, capturing the pointer on a native range can swallow all input
  // events after the initial press. Use one fixed rail for the whole gesture;
  // only the release submits a command. Keyboard edits stay native.
  function previewSeek(pointerId: number, x: number) {
    const rail = seekGestureRef.current;
    if (!rail || rail.pointerId !== pointerId) return;
    // A rounded touch coordinate can miss the endpoint by half a pixel.
    // On a two-hour film and a phone this would skip several seconds.
    const offset = x - rail.start;
    const position =
      offset <= 0.5
        ? 0
        : offset >= rail.width - 0.5
          ? rail.duration
          : Math.min(
              round((offset / rail.width) * rail.duration, 1),
              rail.duration,
            );
    seekDraftRef.current = position;
    setSeekDraftSec(position);
  }

  function commitSeek(positionSec: number) {
    if (!isHost || !durationSec) return;
    const next = clamp(positionSec, 0, durationSec);
    setSeekDraftSec(null);
    seekDraftRef.current = null;
    if (!pendingSeekRef.current) sendPlaybackProgress(false);
    const commandId = command({ kind: "seek", positionSec: next });
    if (commandId && getCommandQueue().getPendingIds().includes(commandId)) {
      // Keep the submitted target until it is acknowledged and presented.
      // Otherwise the next key/drag starts from the old, not-yet-seeked frame.
      pendingSeekRef.current = { commandId };
      setPendingSeekSec(next);
    }
  }

  function reloadVodProgram(stalled = false) {
    if (playbackComparisonRef.current === "native") return;
    const video = videoRef.current;
    if (!video) return;
    if (stalled) {
      const current = latestSnapshotRef.current;
      const status = vodStatusRef.current;
      if (
        !seesPageFrames() ||
        !guardCurrentSeat()() ||
        closingRoomRef.current ||
        viewerPausedRef.current ||
        !programEnabledRef.current ||
        playbackComparisonRef.current !== "normal" ||
        !current ||
        !isSteadyVodWait(current, status) ||
        current.media?.id !== video.dataset.mediaId ||
        current.revision !== snapshot?.revision ||
        pendingSeekRef.current ||
        seekDraftRef.current !== null
      )
        return;
    }
    setSyncFailed(false);
    setError("");
    refreshRoomSnapshot();
    if (video.error || stalled) {
      frameRef.current = null;
      video.load();
    }
    getVodController().retry();
    getVodController().userPlay();
  }

  function updateProgramMetrics(video: HTMLVideoElement, event: string) {
    if (
      video === videoRef.current &&
      latestSnapshotRef.current?.mode === "vod" &&
      media.data?.video.codec === "hevc"
    ) {
      if (
        video.videoWidth ||
        video.error ||
        video.seeking ||
        video.paused ||
        event === "loaded-metadata" ||
        event === "waiting"
      ) {
        vodPlayStart.current = null;
        if (missingVodVideo) setMissingVodVideo(false);
      } else if (event === "playing" || event === "time-update") {
        vodPlayStart.current ??= video.currentTime;
        if (!missingVodVideo && noVodPicture(video, vodPlayStart.current))
          setMissingVodVideo(true);
      }
    }
    setPlayheadSec(video.currentTime);
    const buffered = bufferedAhead(video);
    setBufferedAheadSec(buffered);
    writeProgramDiagnostics(video, event, buffered);
  }

  function changePlaybackComparison(mode: PlaybackComparison) {
    if (
      !joined ||
      latestSnapshotRef.current?.mode !== "vod" ||
      getCommandQueue().getPendingIds().length
    )
      return;
    transportWake.clear();
    vodControllerRef.current?.setEnabled(false);
    vodControllerRef.current?.reset();
    vodControllerRef.current = null;
    resetVodEffectCounters();
    playbackComparisonRef.current = mode;
    programEnabledRef.current = false;
    setProgramEnabled(false);
    setPlaybackComparison(mode);
    cancelSeekGesture();
    const video = videoRef.current;
    if (video) {
      video.pause();
      video.playbackRate = 1;
      applyProgramMix(video);
    }
    vodStatusRef.current = null;
    setVodStatus(null);
    setSyncDeltaMs(null);
    setSyncFailed(false);
    setError("");
    recordPlayerEvent(`comparison-${mode}`);
  }

  function writeProgramDiagnostics(
    video: HTMLVideoElement,
    event: string,
    buffered = bufferedAhead(video),
  ) {
    const current = latestSnapshotRef.current;
    if (
      current?.mode === "vod" &&
      !diagnosticsWriteGateRef.current.shouldWrite(performance.now())
    )
      return;
    try {
      const quality = video.getVideoPlaybackQuality?.();
      sessionStorage.setItem(
        "simplewatch.program-diagnostics",
        JSON.stringify({
          updatedAt: new Date().toISOString(),
          event,
          mode: current?.mode ?? "idle",
          codec:
            current?.mode === "live"
              ? reportCodec(liveStatsRef.current?.videoCodec)
              : (media.data?.video.codec ?? null),
          resolution:
            media.data?.video.width && media.data.video.height
              ? `${media.data.video.width}x${media.data.video.height}`
              : null,
          averageBitrateMbps: round(bitrateMbps, 1),
          currentTimeSec: round(video.currentTime, 2),
          durationSec: round(video.duration || durationSec, 2),
          bufferedAheadSec: round(buffered, 2),
          readyState: video.readyState,
          networkState: video.networkState,
          comparisonMode: playbackComparisonRef.current,
          muted: programOutput.level(video) === 0,
          volume: programOutput.level(video),
          playbackRate: video.playbackRate,
          ...(current?.mode === "vod"
            ? {
                effects: vodEffectsRef.current,
                positionDriftSec: vodStatusRef.current?.driftSec ?? null,
                presentedTimeSec: frameRef.current?.mediaTime ?? null,
                frameAgeMs:
                  frameObservedAtMsRef.current === null
                    ? null
                    : Math.round(
                        performance.now() - frameObservedAtMsRef.current,
                      ),
                readyStateMeaning: "2=仅当前数据，3=未来数据，4=足够数据",
              }
            : {}),
          stalls: stallCountRef.current,
          droppedFrames: quality?.droppedVideoFrames ?? null,
          totalFrames: quality?.totalVideoFrames ?? null,
          liveAudioTracks: liveStreamRef.current?.getAudioTracks().length ?? 0,
          liveVideoTracks: liveStreamRef.current?.getVideoTracks().length ?? 0,
          rejectedLiveTracks: rejectedLiveTracksRef.current,
          syncDeltaMs,
          clockRttMs,
          serverAudioTracks: liveReading?.audioTrackCount ?? null,
          serverVideoTracks: liveReading?.videoTrackCount ?? null,
          readerGeneration: liveReaderGenerationRef.current,
        }),
      );
    } catch {
      // Optional diagnostics must never interrupt media events or play().
    }
  }

  function copyPlaybackReport() {
    // Capture live refs now: no navigation, no video command, no stale storage
    // flush and no network request. The exporter whitelists every field.
    const video = videoRef.current;
    const quality = video?.getVideoPlaybackQuality?.();
    const report = serializePlayerReport({
      buildId: PLAYER_BUILD,
      latestBuildId: latestPlayerBuild,
      online: navigator.onLine,
      visibility: document.visibilityState,
      room: {
        connected,
        voiceState,
        revision: latestSnapshotRef.current?.revision,
      },
      controller: vodStatusRef.current,
      program: {
        mode: latestSnapshotRef.current?.mode,
        codec: isLive
          ? reportCodec(
              isHost
                ? liveReading?.videoCodec
                : liveStatsRef.current?.videoCodec,
            )
          : media.data?.video.codec,
        averageBitrateMbps: isLive
          ? liveStatsRef.current?.bitrateMbps
          : bitrateMbps,
        currentTimeSec: video?.currentTime,
        durationSec: video?.duration,
        bufferedAheadSec: video ? bufferedAhead(video) : null,
        readyState: video?.readyState,
        networkState: video?.networkState,
        comparisonMode: playbackComparisonRef.current,
        audioPath: isLive && !isHost ? programOutput.liveOutput : null,
        outputBlocked: programBlocked,
        muted: video ? programOutput.level(video) === 0 : undefined,
        paused: video?.paused,
        seeking: video?.seeking,
        volume: video ? programOutput.level(video) : undefined,
        playbackRate: video?.playbackRate,
        effects: vodEffectsRef.current,
        positionDriftSec: vodStatusRef.current?.driftSec,
        presentedTimeSec: frameRef.current?.mediaTime,
        frameAgeMs:
          frameObservedAtMsRef.current === null
            ? null
            : performance.now() - frameObservedAtMsRef.current,
        stalls: stallCountRef.current,
        droppedFrames: quality?.droppedVideoFrames,
        totalFrames: quality?.totalVideoFrames,
        syncDeltaMs,
        clockRttMs,
      },
      live: liveStatsRef.current,
      trace: traceRef.current,
    });
    const fallback = () => {
      setReportText(report);
      setReportCopyState(
        "自动复制不可用，请在下方选中并复制报告；播放不会中断。",
      );
    };
    try {
      void navigator.clipboard
        .writeText(report)
        .then(() => {
          setReportText("");
          setReportCopyState("已复制脱敏播放报告（含最近事件），播放未中断。");
        })
        .catch(fallback);
    } catch {
      fallback();
    }
  }

  // Modal confirmations are asynchronous. An account change, pending device
  // handoff or room close must not let a stale button operate on a new seat.
  function guardCurrentSeat() {
    const generation = currentSessionGeneration();
    const roomGeneration = roomGenerationRef.current;
    return () => {
      const auth = useSession.getState();
      const current = latestSnapshotRef.current;
      return Boolean(
        mountedRef.current &&
        generation === currentSessionGeneration() &&
        roomGeneration === roomGenerationRef.current &&
        current?.roomId === roomId &&
        current.status === "active" &&
        auth.account &&
        auth.account.id === account?.id &&
        auth.memberId &&
        auth.memberId === memberId &&
        current.members.some((entry) => entry.id === memberId) &&
        latestIsHostRef.current === isHost,
      );
    };
  }

  async function removeMember(targetMemberId: string) {
    const target = snapshot?.members.find(
      (entry) => entry.id === targetMemberId,
    );
    if (!roomCsrf || !isHost || !target || target.id === memberId) return;
    const current = guardCurrentSeat();
    if (
      !(await confirmAction({
        title: "移出成员？",
        message: target.nickname + " 将离开本场放映，仍可在语音频道通话。",
        confirm: "确认移出",
        danger: true,
      }))
    )
      return;
    const csrf = useSession.getState().roomCsrf;
    if (
      !current() ||
      !csrf ||
      !latestSnapshotRef.current?.members.some(
        (entry) =>
          entry.id === targetMemberId && entry.accountId === target.accountId,
      )
    )
      return;
    try {
      const result = await api<RoomSnapshot>(
        `/api/v1/rooms/${roomId}/members/${targetMemberId}/kick`,
        {
          method: "POST",
          headers: { "x-csrf-token": csrf },
          body: JSON.stringify({ reason: "host_removed" }),
        },
      );
      if (current()) {
        acceptRoomSnapshot(result);
      }
    } catch (reason) {
      if (current())
        setError(reason instanceof Error ? reason.message : "移出成员失败");
    }
  }

  async function authorizeTab(signal: AbortSignal) {
    const current = guardCurrentSeat();
    const active = () =>
      !signal.aborted &&
      !awayRef.current &&
      !closingRoomRef.current &&
      current() &&
      socketRef.current?.readyState === WebSocket.OPEN &&
      latestSnapshotRef.current?.mode === "live" &&
      latestSnapshotRef.current.revision === snapshot?.revision;
    if (!active() || !account || !memberId || !snapshot)
      throw new Error("直播席位已变更");
    const seat = { accountId: account.id, memberId, roomId, stamp: seatStamp };
    return requestShareCredential(
      seat,
      signal,
      () =>
        active() ? { ...seat, csrf: useSession.getState().roomCsrf } : null,
      (bootstrap) => {
        setRoomCsrf(bootstrap.csrfToken);
        acceptRoomSnapshot(bootstrap.snapshot);
      },
      snapshot.revision,
    );
  }
  async function leaveRoom() {
    if (!roomCsrf || isHost || closingRoomRef.current) return;
    const current = guardCurrentSeat();
    if (
      !(await confirmAction({
        title: "离开放映室？",
        message: "本场不再自动加入，语音通话继续。" + shareReminder,
        confirm: "离开放映室",
        danger: true,
      }))
    )
      return;
    const csrf = useSession.getState().roomCsrf;
    if (!current() || !csrf || closingRoomRef.current) return;
    closingRoomRef.current = true;
    setClosingRoom(true);
    stopRoomMedia();
    try {
      await requestInSeat<void>(
        {
          account,
          roomId,
          memberId,
          stamp: seatStamp,
          current,
          accept: setRoomCsrf,
        },
        { kind: "leave" },
        csrf,
        AbortSignal.timeout(12000),
      );
      if (!current()) return;
      setMemberId(null);
      void navigate("/", { replace: true });
    } catch (reason) {
      if (current()) {
        closingRoomRef.current = false;
        setClosingRoom(false);
        setError(
          reason instanceof ApiError
            ? reason.message.replace(/。$/, "") + "。本机已停止播放。"
            : "本机已停止播放，尚未确认离场。请检查连接后重试。",
        );
      }
    }
  }

  async function closeRoom() {
    if (!roomCsrf || !isHost || closingRoomRef.current) return;
    const current = guardCurrentSeat();
    if (
      !(await confirmAction({
        title: "关闭放映室？",
        message:
          (isLive
            ? liveCloseCopy(latestLiveSource.current?.sourceType).confirm
            : "所有人将离开放映室，语音通话继续。") + shareReminder,
        confirm: "关闭放映室",
        danger: true,
      }))
    )
      return;
    const csrf = useSession.getState().roomCsrf;
    if (!current() || !csrf || closingRoomRef.current) return;
    const generation = currentSessionGeneration();
    const currentRoom = () =>
      mountedRef.current &&
      roomIdRef.current === roomId &&
      generation === currentSessionGeneration() &&
      useSession.getState().account?.id === account?.id;
    closingRoomRef.current = true;
    const finalProgress = samplePlaybackProgress(false);
    setClosingRoom(true);
    stopRoomMedia();
    try {
      await requestInSeat<void>(
        {
          account,
          roomId,
          memberId,
          stamp: seatStamp,
          current,
          accept: setRoomCsrf,
        },
        {
          kind: "close",
          ...(finalProgress ? { body: JSON.stringify({ finalProgress }) } : {}),
        },
        csrf,
        AbortSignal.timeout(12000),
      );
      if (currentRoom()) void navigate("/admin", { replace: true });
    } catch (closeError) {
      if (currentRoom()) {
        closingRoomRef.current = false;
        setClosingRoom(false);
        const detail =
          closeError instanceof ApiError
            ? closeError.message.replace(/。$/, "") + "。"
            : "";
        if (isLive || latestSnapshotRef.current?.mode === "live")
          setError(
            detail +
              liveCloseCopy(latestLiveSource.current?.sourceType).unconfirmed,
          );
        else
          setError(
            detail
              ? detail + "本机已停播。"
              : "本机已停播，关房尚未确认。请在放映控制检查房间状态。",
          );
      }
    }
  }
  function stopRoomMedia() {
    unsentEnd.current = null;
    viewerPausedRef.current = false;
    setViewerPaused(false);
    tabPublisher.current?.stop();
    transportWake.clear();
    programEnabledRef.current = false;
    setProgramEnabled(false);
    vodControllerRef.current?.setEnabled(false);
    vodControllerRef.current?.reset();
    const video = videoRef.current;
    if (video) {
      video.muted = true;
      video.pause();
    }
    closeLiveProgram();
  }

  function reconnectLiveProgram() {
    if (
      closingRoomRef.current ||
      isHost ||
      latestSnapshotRef.current?.mode !== "live"
    )
      return;
    programOutput.unlock();
    setError("");
    // The button can be used while waiting for a signal. Never destroy a
    // healthy peer, a pending offer or the freshness gate on a second click.
    const needsSignal =
      liveState !== "online" ||
      !sourceConfirmed ||
      (liveRefreshAfter.current !== null &&
        liveStatus.dataUpdatedAt <= liveRefreshAfter.current);
    if (needsSignal) {
      void liveStatus.refetch({ cancelRefetch: false });
      if (
        liveReaderRef.current ||
        liveConnectingRef.current ||
        liveRefreshAfter.current !== null
      )
        return;
    }
    if (
      liveConnectingRef.current ||
      liveStateRef.current === "connecting" ||
      liveRetryTimerRef.current
    )
      return;
    closeLiveProgram();
    liveRetryBlockedRef.current = null;
    viewerPausedRef.current = false;
    setViewerPaused(false);
    programEnabledRef.current = true;
    setProgramEnabled(true);
    setLiveRetry((value) => value + 1);
  }

  function setParticipantVolume(id: string, value: number) {
    const member = snapshot?.members.find((candidate) => candidate.id === id);
    if (!member || member.id === memberId) return;
    const idOfAccount = member.accountId;
    if (idOfAccount)
      setPreferences((current) =>
        withParticipantVolume(current, idOfAccount, value),
      );
    else
      setTransientVoiceVolumes((previous) => ({
        ...previous,
        [`member:${id}`]: value,
      }));
  }

  if (!joined)
    return (
      <main className="room-shell join-room-shell">
        <Link to="/" className="room-brand" aria-label="返回门厅">
          <Brand />
        </Link>
        <section className="room-arrival" aria-live="polite">
          {error ? (
            <>
              <span className="room-arrival-icon">
                <Icon name={mayRetryEntry ? "refresh" : "user"} size={30} />
              </span>
              <h1>暂时无法入场</h1>
              <p>{error}</p>
              {mayRetryEntry && (
                <button
                  type="button"
                  className="button-primary room-arrival-action"
                  onClick={() => {
                    setError("");
                    setMayRetryEntry(false);
                    setEntryAttempt((value) => value + 1);
                  }}
                >
                  <Icon name="refresh" size={18} />
                  重新连接
                </button>
              )}
              <Link
                to="/"
                className={
                  mayRetryEntry
                    ? "button-quiet room-arrival-action"
                    : "button-primary room-arrival-action"
                }
              >
                <Icon name="arrow-left" size={18} />
                返回门厅
              </Link>
            </>
          ) : (
            <>
              <FilmLeader />
              <h1>正在进入放映室</h1>
            </>
          )}
        </section>
      </main>
    );

  const appUpdate = latestPlayerBuild && latestPlayerBuild !== PLAYER_BUILD;
  const native = playbackComparison === "native" && isVod;
  const playing = snapshot?.transport?.state === "playing";
  const canRestore =
    viewerPaused ||
    (programEnabled && programBlocked && preferences.programVolume > 0) ||
    (vodStatus?.phase === "autoplay-blocked" && isVod) ||
    (isLive && (liveProgramState === "error" || liveProgramState === "paused"));
  const restoreSoundOnly =
    programEnabled &&
    programBlocked &&
    !viewerPaused &&
    preferences.programVolume > 0 &&
    ((isVod && vodStatus?.phase !== "autoplay-blocked") ||
      (isLive && liveProgramState === "playing"));
  function restoreOutput() {
    if (closingRoomRef.current) return;
    if (!restoreSoundOnly) {
      void enableProgramSound();
      return;
    }
    programOutput.unlock();
    if (videoRef.current) applyProgramMix(videoRef.current);
  }
  const signalBadge = liveBadge(
    liveReading,
    liveState,
    Boolean(liveIssue),
    liveProgramState === "playing" && !isHost ? liveStats : null,
    !isHost && (liveStalled || liveProgramState === "error"),
  );
  const returnState = { returnTo: "/room/" + roomId };
  const retainCall = (event: React.MouseEvent) => {
    if (
      !present ||
      !call ||
      event.button !== 0 ||
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    )
      return;
    if (closingRoomRef.current) return;
    const retainAudio = keepRoom || Boolean(tabPublisher.current);
    const pip = isProgramInPictureInPicture(videoRef.current);
    if (retainAudio || pip) {
      retainedForPipOnly.current = pip && !retainAudio;
      if (document.fullscreenElement === screenRef.current)
        void document.exitFullscreen().catch(() => undefined);
      call.retain();
    }
  };
  const immersive = screen.theater || screen.fullscreen;
  const exitAction = closingRoom
    ? isHost
      ? "正在关房"
      : "正在离场"
    : isHost
      ? "关闭房间"
      : "退出房间";
  const mediaTitle = isLive
    ? isHost
      ? "直播控制"
      : "同步直播"
    : snapshot?.media?.title;
  const previousUnavailable =
    !snapshot?.media ||
    (media.error instanceof ApiError && media.error.status === 404) ||
    (!!media.data && !["published", "compatible"].includes(media.data.state));
  const atEnd = isVod && durationSec > 0 && playheadSec >= durationSec - 0.01;
  const showEnd =
    isHost &&
    atEnd &&
    !playing &&
    !native &&
    !picking &&
    !away &&
    !canRestore &&
    !syncFailed &&
    seekDraftSec === null &&
    pendingSeekSec === null &&
    (snapshot?.transport?.positionSec ?? 0) >= durationSec - 0.01;
  const programQueue = (filter = "", hasLibraryMatches = false) =>
    isHost && (
      <HostProgramQueue
        filter={filter}
        libraryAvailable={
          picking &&
          (hasLibraryMatches ||
            library.isLoading ||
            library.isError ||
            (!filter && Boolean(returnFilm)))
        }
        playingItemId={isVod ? (activeItem?.id ?? null) : null}
        playing={playing}
        onShowCurrent={() => {
          showStage();
          if (!playing || videoRef.current?.ended) void toggleVodPlayback();
        }}
        controlsReady={sourceReady}
        program={program.data}
        transfers={programTransfers}
        transferUnavailable={watchTransfers && edgeTransfers.isError}
        loading={program.isLoading}
        error={program.error}
        pendingItemId={pendingProgramItemId}
        preparingId={episodePrep.preparingId}
        preparationNotice={episodePrep.preparationNotice}
        onPrepare={(item) => void episodePrep.request(program.data, item)}
        onManage={retainCall}
        suspendedItemId={isLive ? (activeItem?.id ?? null) : null}
        ended={atEnd}
        onActivate={(item, trigger, restart) =>
          void changeProgram(() =>
            activateProgramItem(item, trigger, true, restart),
          )
        }
      />
    );
  const returnFilm = isHost &&
    isLive &&
    snapshot?.media &&
    !previousUnavailable && (
      <button
        type="button"
        className="source-resume"
        disabled={!sourceReady}
        title={snapshot.media.title}
        aria-label={"返回服务器影片：" + snapshot.media.title}
        onClick={() =>
          void changeProgram(() => command({ kind: "restore-vod" }))
        }
      >
        <Icon name="arrow-left" size={18} />
        <span>恢复点播</span>
        <strong>{snapshot.media.title}</strong>
        <span>{formatMediaTime(snapshot.transport?.positionSec ?? 0)}</span>
      </button>
    );
  const switcher = isHost && (
    <SourceSwitch
      live={isLive}
      ready={sourceReady}
      picking={picking}
      onPick={openPicker}
      onLive={switchToLive}
    />
  );
  const hasProgram = program.data?.items.some(
    (item) => item.playbackState !== "removed",
  );
  const startState: LibraryStartState | null =
    !isHost ||
    isVod ||
    isLive ||
    library.isPending ||
    program.isLoading ||
    queueChoices.length ||
    mediaChoices?.length
      ? null
      : program.isError || library.isError
        ? "unavailable"
        : hasProgram
          ? "queued"
          : library.data?.some((item) => item.state === "scanning")
            ? "scanning"
            : library.data?.length
              ? "unsupported"
              : "empty";
  const hostSelection = startState ? (
    <LibraryStart
      state={startState}
      onManage={retainCall}
      onBrowse={openPicker}
      onRetry={() => {
        void program.refetch();
        void library.refetch();
      }}
    />
  ) : (
    isHost && (
      <section className="host-controls" aria-label="主持控制">
        <strong>主持控制</strong>
        <label className="room-select-film">
          <Icon name="film" size={20} />
          <FilmSelect
            ready={sourceReady}
            hasSource={isLive || isVod}
            current={
              isVod
                ? activeItem
                  ? "queue:" + activeItem.id
                  : (snapshot?.media?.id ?? "")
                : ""
            }
            loading={library.isLoading || program.isLoading}
            failed={library.isError}
            readingQueue={program.isLoading}
            queueChoices={queueChoices}
            mediaChoices={mediaChoices}
            onChoose={(trigger) => {
              if (!trigger.value.startsWith("queue:")) {
                chooseFilm(trigger.value, trigger);
                return;
              }
              const item = queueChoices.find(
                (candidate) => "queue:" + candidate.id === trigger.value,
              );
              if (item)
                void changeProgram(() =>
                  activateProgramItem(item, trigger, true),
                );
            }}
          />
          <Icon name="chevron-down" size={16} />
        </label>
        <button
          type="button"
          className="room-source-action"
          onClick={openPicker}
        >
          <Icon name="list" size={19} />
          浏览节目单
        </button>
        {library.isError && (
          <button
            type="button"
            className="room-light-action"
            onClick={() => void library.refetch()}
          >
            重试片库
          </button>
        )}
      </section>
    )
  );

  return (
    <>
      {away && (
        <BackgroundCall
          onReturn={() => {
            if (call?.beforeReturn.current) call.beforeReturn.current();
            else void navigate(returnState.returnTo, { replace: true });
          }}
          onStopSharing={sharing ? () => tabPublisher.current?.stop() : null}
        />
      )}
      <main
        hidden={away}
        inert={away}
        ref={screenRef}
        className={`room-shell${screen.theater ? " theater-mode" : ""}${compactAudience ? " room-compact" : ""}`}
        data-screen-mode={snapshot?.mode ?? "idle"}
        data-immersive={immersive}
        data-host={isHost}
        data-picking={picking && isHost}
      >
        {embedded && !away && immersive && <RoomShareStop />}
        <header className="room-header">
          <span className="room-brand">
            <Brand />
            {embedded && !away && !immersive && <RoomShareStop />}
          </span>
          <span
            className="room-signal"
            data-online={connected && !reclaimingSync}
          >
            <i aria-hidden="true" />
            {connected
              ? reclaimingSync
                ? "正在校准"
                : "同步在线"
              : "正在重连"}
          </span>
          {!immersive && switcher}
          <nav className="room-links" aria-label="放映室操作">
            {isHost && <StudioReturn onReturn={retainCall} />}
            <Link
              to="/settings"
              className="room-tool"
              title="设置"
              aria-label="设置"
              state={returnState}
              onClick={retainCall}
            >
              <Icon name="settings" size={20} />
            </Link>
            <Link
              to="/diagnostics"
              className="room-tool room-diagnostic-link"
              title="诊断"
              aria-label="诊断"
              state={returnState}
              onClick={retainCall}
            >
              <Icon name="activity" size={21} />
            </Link>
            <button
              type="button"
              className="room-roster-toggle"
              aria-pressed={!compactAudience}
              aria-controls="room-company"
              aria-label={compactAudience ? "展开同场侧栏" : "收起同场侧栏"}
              title={compactAudience ? "展开同场侧栏" : "收起同场侧栏"}
              onClick={() => {
                setCompactAudience((value) => !value);
              }}
            >
              <Icon name="users" size={19} />
              {compactAudience && (
                <CompactCount fallback={onlinePlaybackEndpoints} />
              )}
            </button>
            <button
              type="button"
              className="room-exit"
              aria-label={exitAction}
              title={exitAction}
              aria-busy={closingRoom}
              disabled={closingRoom}
              onClick={() => void (isHost ? closeRoom() : leaveRoom())}
            >
              <Icon name={closingRoom ? "refresh" : "logout"} size={19} />
              <span>{exitAction}</span>
            </button>
          </nav>
        </header>
        <div
          className={appUpdate ? "room-update" : "sr-only"}
          role="status"
          aria-label="播放器版本"
        >
          <span className={appUpdate ? "sr-only" : undefined}>
            播放器版本 {PLAYER_BUILD.slice(0, 12)}
          </span>
          {appUpdate && (
            <>
              <Icon name="refresh" size={18} />
              <span>
                已有新版 {latestPlayerBuild.slice(0, 12)}，可在观影结束后更新。
              </span>
              <button
                type="button"
                className="room-light-action"
                onClick={() => window.location.reload()}
              >
                刷新更新播放器
              </button>
            </>
          )}
        </div>
        {closingRoom ? (
          <div className="room-toast" role="status">
            {exitAction}…
          </div>
        ) : reclaimingSync && immersive ? (
          <div className="room-toast room-recovering" role="status">
            <Icon name="wifi" size={16} /> 同步重连中
          </div>
        ) : (
          screen.notice && (
            <div className="room-toast" role="status">
              {screen.notice}
            </div>
          )
        )}
        <div className="screen-layout">
          <section className="screen-frame" aria-label="放映银幕">
            {isHost && picking && !away && (
              <FilmPicker
                ready={sourceReady}
                queue={programQueue}
                hasQueue={Boolean(program.data?.items.length)}
                library={mediaChoices}
                currentId={isVod ? snapshot?.media?.id : undefined}
                loading={library.isLoading}
                failed={library.isError}
                error={
                  native
                    ? "当前为原生播放。请先在「播放诊断」切回正常同步。"
                    : error
                }
                onSelect={(id, trigger) => chooseFilm(id, trigger, true)}
                onRetry={() => void library.refetch()}
                status={
                  isLive
                    ? livePickerLabel(liveReading, liveState)
                    : isVod
                      ? playing
                        ? "点播仍在继续"
                        : "点播已暂停"
                      : ""
                }
                restore={returnFilm}
                onClose={() => {
                  showStage();
                  screenRef.current
                    ?.querySelector<HTMLButtonElement>(".source-switch button")
                    ?.focus({ preventScroll: true });
                }}
                onStandby={
                  isLive
                    ? () =>
                        void changeProgram(
                          () => command({ kind: "leave-live" }),
                          true,
                        )
                    : undefined
                }
              />
            )}
            <div
              className="room-player"
              data-native={native}
              data-watching={canWatch}
            >
              <div className="room-picture">
                {isLive && !isHost ? (
                  <>
                    <video
                      key="live-program"
                      ref={videoRef}
                      controls={false}
                      playsInline
                      aria-label="直播画面"
                      onLoadedData={(event) => {
                        if (
                          readerSignal.current.videoCodec === "H265" &&
                          liveStateRef.current === "connecting"
                        )
                          confirmLegacyLivePlayback(event.currentTarget);
                      }}
                      onPause={(event) => updateLivePause(event.currentTarget)}
                      onPlaying={(event) =>
                        updateLivePause(event.currentTarget)
                      }
                    />
                    {liveProgramState !== "playing" &&
                      liveProgramState !== "paused" && (
                        <div className="room-live-waiting">
                          <div className="director-beacon" aria-hidden="true">
                            <i />
                            <i />
                            <i />
                            <Icon name="radio" size={30} />
                          </div>
                          <span>
                            {liveReading?.draining
                              ? "正在切换直播"
                              : liveState === "unknown"
                                ? "暂时无法确认直播信号，正在重试"
                                : liveIssue
                                  ? "等待主持人调整推流"
                                  : !liveState
                                    ? "正在检查直播信号"
                                    : liveState === "offline"
                                      ? "等待直播信号"
                                      : viewerPaused
                                        ? "本机已暂停"
                                        : !programEnabled
                                          ? "直播已开始"
                                          : liveProgramState === "error"
                                            ? liveRetryBlockedRef.current ===
                                              "hevc"
                                              ? "本次未能播放 H.265 · 可重试或改用 H.264"
                                              : "直播连接中断"
                                            : "正在连接直播"}
                          </span>
                        </div>
                      )}
                  </>
                ) : isLive && isHost ? (
                  <LiveDirector
                    status={liveReading}
                    state={liveState}
                    onSetup={() => setObsGuide(true)}
                  />
                ) : snapshot?.media ? (
                  <video
                    key={snapshot.media.id}
                    aria-label={snapshot.media.title}
                    ref={videoRef}
                    data-media-id={snapshot.media.id}
                    data-comparison-mode={playbackComparison}
                    src={`/api/v1/media/${snapshot.media.id}/content`}
                    controls={playbackComparison === "native"}
                    playsInline
                    preload="auto"
                    onLoadedMetadata={(event) => {
                      updateProgramMetrics(
                        event.currentTarget,
                        "loaded-metadata",
                      );
                      reconcileVod("loaded-metadata");
                    }}
                    onCanPlay={() => reconcileVod("can-play")}
                    onLoadedData={() => reconcileVod("loaded-data")}
                    onSeeking={() => {
                      vodPlayStart.current = null;
                      if (missingVodVideo) setMissingVodVideo(false);
                      reconcileVod("seeking");
                    }}
                    onSeeked={() => reconcileVod("seeked")}
                    onTimeUpdate={(event) =>
                      updateProgramMetrics(event.currentTarget, "time-update")
                    }
                    onProgress={(event) =>
                      updateProgramMetrics(event.currentTarget, "progress")
                    }
                    onRateChange={(event) => {
                      recordPlayerEvent("rate-observed");
                      writeProgramDiagnostics(
                        event.currentTarget,
                        "rate-change",
                      );
                    }}
                    onStalled={(event) => {
                      // A stalled download can coexist with playable buffered data.
                      // Observe it; only waiting invokes playback recovery protection.
                      recordPlayerEvent("media-stalled");
                      writeProgramDiagnostics(event.currentTarget, "stalled");
                    }}
                    onPlaying={(event) => {
                      updateProgramMetrics(event.currentTarget, "playing");
                      reconcileVod("playing");
                    }}
                    onPause={(event) => {
                      updateProgramMetrics(event.currentTarget, "pause");
                      sendPlaybackProgress(false);
                    }}
                    onEnded={(event) => {
                      updateProgramMetrics(event.currentTarget, "ended");
                      sendPlaybackProgress(false);
                      if (
                        isHost &&
                        playing &&
                        !native &&
                        !closingRoomRef.current &&
                        !pendingSeekRef.current &&
                        event.currentTarget === videoRef.current &&
                        event.currentTarget.ended &&
                        snapshot?.revision ===
                          latestSnapshotRef.current?.revision &&
                        !getCommandQueue().getPendingIds().length &&
                        snapshot?.media?.id ===
                          event.currentTarget.dataset.mediaId &&
                        snapshot?.media
                      ) {
                        if (
                          hostControlsReady &&
                          socketRef.current?.readyState === WebSocket.OPEN
                        ) {
                          command({ kind: "pause" });
                        } else {
                          unsentEnd.current = {
                            roomId,
                            mediaId: snapshot.media.id,
                            revision: snapshot.revision,
                          };
                        }
                      }
                    }}
                    onWaiting={(event) => {
                      stallCountRef.current += 1;
                      updateProgramMetrics(event.currentTarget, "waiting");
                      reconcileVod("waiting");
                    }}
                    onError={(event) => {
                      if (event.target !== event.currentTarget) return;
                      updateProgramMetrics(event.currentTarget, "error");
                      reconcileVod("error");
                      setError(
                        mediaErrorMessage(
                          event.currentTarget.error?.code ?? null,
                          media.data?.video.codec,
                        ),
                      );
                    }}
                  >
                    {media.data?.subtitles.map((subtitle) => (
                      <track
                        key={subtitle.id}
                        data-caption-id={subtitle.id}
                        kind="subtitles"
                        src={`/api/v1/subtitles/${subtitle.id}`}
                        srcLang={subtitle.language}
                        label={subtitle.label}
                      />
                    ))}
                  </video>
                ) : (
                  <div className="blank-screen" data-standby={!isHost}>
                    <Projector />
                    <h1 className="sr-only">放映室待机</h1>
                    {isHost && !picking && (
                      <div className="room-idle-content">{hostSelection}</div>
                    )}
                  </div>
                )}
                {present &&
                  isSteadyVodWait(snapshot, vodStatus) &&
                  programEnabled &&
                  !programBlocked &&
                  !viewerPaused &&
                  !away &&
                  !picking &&
                  !closingRoom &&
                  !reclaimingSync &&
                  !pendingCommandCount &&
                  seekDraftSec === null &&
                  pendingSeekSec === null &&
                  playbackComparison === "normal" && (
                    <VodBuffering
                      key={snapshot.revision}
                      videoRef={videoRef}
                      status={vodStatus}
                      onRetry={() => reloadVodProgram(true)}
                    />
                  )}
                {showEnd && (
                  <EpisodeEnd
                    next={
                      activeItem && !program.error && !program.isLoading
                        ? nextProgramItem(program.data, activeItem.id)
                        : undefined
                    }
                    transfers={programTransfers}
                    locked={!sourceReady}
                    onReplay={() => void toggleVodPlayback()}
                    onPick={openPicker}
                    onPrepare={
                      program.data?.state === "active"
                        ? (item) => void episodePrep.request(program.data, item)
                        : undefined
                    }
                    preparingId={episodePrep.preparingId}
                    notice={episodePrep.preparationNotice}
                    onNext={(item, trigger) =>
                      void changeProgram(() =>
                        activateProgramItem(item, trigger, true),
                      )
                    }
                  />
                )}
                {seekDraftSec !== null && isVod && !native && (
                  <output aria-live="off" className="room-seek-time">
                    {formatMediaTime(seekDraftSec)}
                    <span> / {formatMediaTime(durationSec)}</span>
                  </output>
                )}
              </div>
              {canWatch && (
                <ProgramControls
                  key={isLive ? "live" : snapshot?.media?.id}
                  videoRef={videoRef}
                  live={isLive}
                  native={native}
                  title={isLive ? signalBadge.label : (mediaTitle ?? "")}
                  signalTone={signalBadge.tone}
                  playing={playing}
                  reconnecting={!connected || reclaimingSync || closingRoom}
                  liveReady={liveState === "online" && !liveReading?.draining}
                  host={isHost}
                  canControl={hostControlsReady}
                  pending={pendingCommandCount > 0}
                  allowRate={playbackComparison === "normal"}
                  rate={snapshot?.transport?.rate ?? 1}
                  volume={preferences.programVolume}
                  subtitles={media.data?.subtitles}
                  captionChoice={captionsForSeat}
                  captionSeat={
                    account && memberId
                      ? `${roomId}:${account.id}:${memberId}`
                      : ""
                  }
                  restoreSoundOnly={restoreSoundOnly}
                  soundUnlocked={programEnabled}
                  canRestore={canRestore}
                  fullscreen={screen.fullscreen}
                  theater={screen.theater}
                  onToggle={() => void toggleVodPlayback()}
                  onSeek={(delta) => commitSeek(displayedPositionSec + delta)}
                  onRate={(rate) => command({ kind: "set-rate", rate })}
                  onVolume={(programVolume) => {
                    if (programEnabled && programBlocked && programVolume > 0)
                      programOutput.unlock();
                    setPreferences((current) => ({
                      ...current,
                      programVolume,
                    }));
                  }}
                  onToggleMute={() =>
                    setPreferences((current) => ({
                      ...current,
                      programVolume:
                        current.programVolume > 0
                          ? 0
                          : current.previousProgramVolume,
                    }))
                  }
                  onSound={restoreOutput}
                  onReconnect={reconnectLiveProgram}
                  onFullscreen={() => void screen.toggleFullscreen()}
                  onTheater={screen.toggleTheater}
                >
                  <div
                    className="playback-scrubber"
                    data-seeking={seekDraftSec !== null}
                  >
                    <time>
                      <span aria-hidden="true">
                        {formatMediaTime(durationSec)}
                      </span>
                      <span>{formatMediaTime(displayedPositionSec)}</span>
                    </time>
                    <input
                      key={`${roomId}:${snapshot?.mode}:${snapshot?.media?.id ?? "none"}`}
                      aria-label="播放进度"
                      aria-valuetext={
                        formatMediaTime(displayedPositionSec) +
                        " / " +
                        formatMediaTime(durationSec)
                      }
                      type="range"
                      min="0"
                      max={Math.max(durationSec, 0.1)}
                      step="0.1"
                      disabled={!hostControlsReady || durationSec <= 0}
                      value={displayedPositionSec}
                      style={
                        {
                          "--playhead-percent": `${durationSec ? (displayedPositionSec / durationSec) * 100 : 0}%`,
                          "--buffered-percent": `${durationSec ? (Math.min(durationSec, playheadSec + bufferedAheadSec) / durationSec) * 100 : 0}%`,
                        } as CSSProperties
                      }
                      onPointerDown={(event) => {
                        const input = event.currentTarget;
                        if (
                          input.disabled ||
                          !event.isPrimary ||
                          event.button !== 0 ||
                          seekGestureRef.current
                        )
                          return;
                        event.preventDefault();
                        const rect = input.getBoundingClientRect();
                        const thumb = Number.parseFloat(
                          getComputedStyle(input).getPropertyValue("--thumb"),
                        );
                        if (!(thumb > 0 && rect.width > thumb)) return;
                        input.focus({ preventScroll: true });
                        input.setPointerCapture(event.pointerId);
                        seekGestureRef.current = {
                          pointerId: event.pointerId,
                          start: rect.left + thumb / 2,
                          width: rect.width - thumb,
                          duration: durationSec,
                        };
                        previewSeek(event.pointerId, event.clientX);
                      }}
                      onPointerMove={(event) =>
                        previewSeek(event.pointerId, event.clientX)
                      }
                      onChange={(event) => {
                        if (seekGestureRef.current) return;
                        seekDraftRef.current = Number(
                          event.currentTarget.value,
                        );
                        setSeekDraftSec(seekDraftRef.current);
                      }}
                      onPointerUp={(event) => {
                        if (
                          seekGestureRef.current?.pointerId !== event.pointerId
                        )
                          return;
                        seekGestureRef.current = null;
                        if (!hostControlsReady || seekDraftRef.current === null)
                          return cancelSeekGesture();
                        commitSeek(seekDraftRef.current);
                      }}
                      onPointerCancel={(event) => {
                        if (
                          seekGestureRef.current?.pointerId === event.pointerId
                        )
                          cancelSeekGesture();
                      }}
                      onLostPointerCapture={(event) => {
                        if (
                          seekGestureRef.current?.pointerId === event.pointerId
                        )
                          cancelSeekGesture();
                      }}
                      onKeyUp={(event) => {
                        if (
                          [
                            "ArrowLeft",
                            "ArrowRight",
                            "ArrowUp",
                            "ArrowDown",
                            "Home",
                            "End",
                            "PageUp",
                            "PageDown",
                          ].includes(event.key) &&
                          !seekGestureRef.current &&
                          seekDraftRef.current !== null
                        )
                          commitSeek(Number(event.currentTarget.value));
                      }}
                      onBlur={(event) => {
                        if (seekGestureRef.current) return cancelSeekGesture();
                        if (seekDraftRef.current === null) return;
                        commitSeek(Number(event.currentTarget.value));
                      }}
                    />
                    <time>{formatMediaTime(durationSec)}</time>
                  </div>
                </ProgramControls>
              )}
            </div>
            <div className="screen-meta" data-idle={!isVod && !isLive}>
              <div className="room-title">
                <span
                  className="room-source-type"
                  data-live={isLive}
                  data-signal={isLive ? signalBadge.tone : undefined}
                >
                  {isLive
                    ? isHost &&
                      !picking &&
                      (liveState === undefined || liveState === "unknown")
                      ? "LIVE"
                      : `LIVE / ${signalBadge.label}`
                    : isVod
                      ? "点播"
                      : "准备放映"}
                </span>
                <span className="sr-only">REV {snapshot?.revision ?? 0}</span>
                {mediaTitle && <h1 title={mediaTitle}>{mediaTitle}</h1>}
              </div>
              {isVod && (
                <div className="room-sync">
                  <span role="status">
                    {reclaimingSync && !native
                      ? "同步重连中"
                      : native
                        ? "原生对照 / 不参与同步"
                        : !programEnabled ||
                            vodStatus?.phase === "autoplay-blocked"
                          ? !playing
                            ? "已暂停"
                            : isHost
                              ? "本机待播放"
                              : "等待加入"
                          : vodPhaseLabel(vodStatus?.phase)}
                  </span>
                  <span>
                    {native ||
                    reclaimingSync ||
                    !programEnabled ||
                    (viewerPaused && !isHost)
                      ? ""
                      : `SYNC ${syncDeltaMs === null ? "—" : `${syncDeltaMs} ms`} · `}
                    RTT{" "}
                    {reclaimingSync || clockRttMs === null
                      ? "—"
                      : `${clockRttMs} ms`}
                  </span>
                </div>
              )}
              {isLive && !isHost && liveProgramState === "playing" && (
                <span className="room-sync" data-health={liveStats?.health}>
                  {viewerHealthLabel(liveStats?.health)}
                </span>
              )}
            </div>
            {syncFailed && isVod && !native && (
              <div className="room-alert" role="alert">
                <Icon name="alert" size={21} />
                <span>暂时无法同步，已停止反复跳转。</span>
                <button
                  type="button"
                  className="room-light-action"
                  onClick={() => reloadVodProgram()}
                >
                  重新同步节目
                </button>
              </div>
            )}
            {(error || liveNotice) && (
              <div className="room-alert" role="alert">
                <Icon name="alert" size={20} />
                <span>{error || liveNotice}</span>
                <button
                  type="button"
                  className="room-tool"
                  aria-label="关闭提示"
                  onClick={() => (error ? setError("") : setLiveNotice(""))}
                >
                  <Icon name="x" size={18} />
                </button>
              </div>
            )}
            {isVod && media.data?.video.codec === "hevc" && missingVodVideo && (
              <div className="room-alert" role="status">
                <Icon name="info" size={20} />
                <span>
                  进度在走，但浏览器没有输出画面。可在「诊断」检测 H.265 播放。
                </span>
              </div>
            )}
            {isVod && highLoadVod && media.data && (
              <div className="room-alert room-load" role="status">
                <Icon name="info" size={20} />
                <strong>高负载原片</strong>
                <span>
                  单端约 {bitrateMbps.toFixed(1)} Mbps
                  <span className="room-load-total">
                    {" "}
                    · {onlinePlaybackEndpoints} 个在线端合计约{" "}
                    {aggregateBitrateMbps.toFixed(1)} Mbps
                  </span>
                </span>
              </div>
            )}
            {!picking && returnFilm}
            {isHost &&
              isLive &&
              (liveState === "online" ||
                (liveState === "offline" && !liveIssue)) && (
                <AudienceMonitor
                  preview={liveState === "offline"}
                  hevc={liveReading?.videoCodec === "H265"}
                  onlineViewers={
                    snapshot?.members
                      .filter((m) => m.online && m.role === "member")
                      .map((m) => m.id) ?? []
                  }
                  listeners={currentListeners(
                    playbackReports,
                    snapshot?.revision,
                    memberId,
                    serverClockRef.current.serverNowMs(),
                  )}
                />
              )}
            {isHost && isLive && (
              <LiveSources
                away={away}
                key={`${roomId}:${memberId}:${account?.id}`}
                publisher={tabPublisher}
                onSharing={setSharing}
                authorize={authorizeTab}
                revision={snapshot?.revision ?? -1}
                sourceState={
                  liveReading?.draining ? undefined : liveReading?.state
                }
                sourceType={liveReading?.sourceType}
                eligible={
                  present &&
                  connected &&
                  !reclaimingSync &&
                  !closingRoom &&
                  !(
                    liveStatus.error instanceof ApiError &&
                    [401, 403, 404].includes(liveStatus.error.status)
                  )
                }
              />
            )}
            {isHost && isLive && (
              <PublishControls
                guide={obsGuide}
                showGuide={setObsGuide}
                config={publishConfig}
                error={publishConfigError}
                onRetry={() => void requestPublishConfig()}
                onRotate={() => void rotatePublishConfig()}
              />
            )}
          </section>
          <aside
            className={`audience-panel${!immersive && !compactAudience ? " company-strip" : ""}`}
            id="room-company"
            aria-label="同场成员与声音"
          >
            <RoomPeople
              signals={signals}
              key={`${roomId}:${memberId}`}
              members={snapshot?.members ?? []}
              memberId={memberId}
              isHost={isHost}
              onRemove={(id) => void removeMember(id)}
              immersive={immersive}
              compact={compactAudience}
              clockRttMs={connected ? clockRttMs : null}
              liveRttMs={
                isLive && liveProgramState === "playing"
                  ? (liveStats?.rttMs ?? null)
                  : null
              }
              preferences={preferences}
              transientVolumes={transientVoiceVolumes}
              onParticipantVolumeChange={setParticipantVolume}
            />
            {isHost &&
              isVod &&
              connected &&
              snapshot?.capabilities?.playbackStatus &&
              !immersive && (
                <ViewerReadiness
                  snapshot={snapshot}
                  reports={playbackReports}
                  now={serverClockRef.current.serverNowMs()}
                />
              )}
            {embedded && !away && <RoomVoiceControls immersive={immersive} />}
          </aside>
          <div className="room-understage">
            {isVod && !picking && hostSelection}
            {!picking && (!startState || hasProgram) && programQueue()}
            <details
              ref={inspectorRef}
              onToggle={(event) => {
                if (event.currentTarget.open && isLive)
                  setLiveStats(liveStatsRef.current);
              }}
              className="playback-diagnostics room-disclosure"
            >
              <summary>
                <Icon name="activity" size={19} />
                <span>播放诊断</span>
                <Icon name="chevron-down" size={17} />
              </summary>
              <section className="room-inspector">
                <header>
                  <div>
                    <h2>当前播放报告</h2>
                    <p>
                      {isLive && !isHost
                        ? "Host 可见播放指标，完整报告仅存本机。"
                        : "仅在本机生成，不自动上传。"}
                    </p>
                  </div>
                  <button
                    className="room-light-action"
                    type="button"
                    onClick={copyPlaybackReport}
                    aria-label="复制当前播放报告（不离开房间）"
                  >
                    <Icon name="copy" size={18} />
                    复制报告
                  </button>
                </header>
                {canWatch && programEnabled && !canRestore && (
                  <button
                    className="room-light-action room-audio-retry"
                    type="button"
                    onClick={() => void enableProgramSound()}
                  >
                    <Icon name="volume" size={18} />
                    重试音频输出
                  </button>
                )}
                {reportCopyState && <p role="status">{reportCopyState}</p>}
                {reportText && (
                  <textarea
                    aria-label="脱敏播放报告"
                    readOnly
                    value={reportText}
                    rows={8}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                )}
                {isVod && (
                  <>
                    <label className="room-compare">
                      当前页面对照模式
                      <select
                        aria-label="当前页面对照模式"
                        value={playbackComparison}
                        disabled={!joined || pendingCommandCount > 0}
                        onChange={(event) =>
                          changePlaybackComparison(
                            event.target.value as PlaybackComparison,
                          )
                        }
                      >
                        <option value="normal">正常同步</option>
                        <option value="native">
                          A：原生播放（不参与同步）
                        </option>
                        <option value="host-only">
                          B：固定1×，仅跟随Host指令
                        </option>
                      </select>
                    </label>
                    <p>切换后请点击播放；刷新后恢复正常同步。</p>
                    {playbackComparison === "host-only" && (
                      <p role="status">
                        固定1×对照已启用：只做初次对齐和主持人明确跳转，不自动纠偏。请主持人保持
                        1×。
                      </p>
                    )}
                    {native && (
                      <p role="status">
                        请用视频自带的播放键，当前不跟随房间进度。
                      </p>
                    )}
                    <dl className="room-readings">
                      <div>
                        <dt>实际倍速</dt>
                        <dd>
                          {videoRef.current?.playbackRate.toFixed(3) ?? "—"}×
                        </dd>
                      </div>
                      <div>
                        <dt>前方缓冲</dt>
                        <dd>{bufferedAheadSec.toFixed(2)} s</dd>
                      </div>
                      <div>
                        <dt>当前音量</dt>
                        <dd>
                          {videoRef.current &&
                          programOutput.level(videoRef.current) > 0
                            ? Math.round(
                                programOutput.level(videoRef.current) * 100,
                              ) + "%"
                            : "静音"}
                        </dd>
                      </div>
                      <div>
                        <dt>速度写入</dt>
                        <dd>{vodEffectsRef.current.rateWrites}</dd>
                      </div>
                      <div>
                        <dt>定位写入</dt>
                        <dd>{vodEffectsRef.current.seekWrites}</dd>
                      </div>
                      <div>
                        <dt>最近操作</dt>
                        <dd>{vodEffectsRef.current.lastAction ?? "无"}</dd>
                      </div>
                      <div>
                        <dt>目标进度</dt>
                        <dd>{vodStatus?.targetSec?.toFixed(2) ?? "—"} s</dd>
                      </div>
                      <div>
                        <dt>最近呈现</dt>
                        <dd>
                          {vodStatus?.presentedTimeSec?.toFixed(2) ?? "—"} s
                        </dd>
                      </div>
                      <div>
                        <dt>定位尝试</dt>
                        <dd>{vodStatus?.seekAttempts ?? 0}</dd>
                      </div>
                      <div>
                        <dt>明确指令</dt>
                        <dd>{vodEffectsRef.current.explicitSeeks}</dd>
                      </div>
                      <div>
                        <dt>自动纠偏</dt>
                        <dd>{vodEffectsRef.current.automaticSeeks}</dd>
                      </div>
                      <div>
                        <dt>初次对齐</dt>
                        <dd>{vodEffectsRef.current.alignmentSeeks}</dd>
                      </div>
                    </dl>
                    <p>
                      {playbackComparisonLabel(playbackComparison)}
                      {!native && " · " + vodSyncSummary(vodStatus?.driftSec)}
                    </p>
                    <p>
                      SYNC 显示播放进度差，正数为落后，负数为超前；RTT
                      为消息往返时间。
                    </p>
                    {vodStatus?.frameEvidence === "unavailable" && (
                      <p>此浏览器不提供逐帧数据，请结合画面确认同步效果。</p>
                    )}
                    {isHost && commandState && <p>最近指令：{commandState}</p>}
                    {media.data && (
                      <p>
                        源文件：{media.data.video.codec?.toUpperCase() ?? "—"} ·{" "}
                        {media.data.video.width ?? "—"} ×{" "}
                        {media.data.video.height ?? "—"} ·{" "}
                        {bitrateMbps.toFixed(1)} Mbps
                        {highLoadVod &&
                          ` · ${onlinePlaybackEndpoints} 个在线端合计约 ${aggregateBitrateMbps.toFixed(1)} Mbps`}
                      </p>
                    )}
                  </>
                )}
                {isLive && !isHost && (
                  <>
                    {liveProgramState === "playing" &&
                      typeof AudioContext !== "undefined" && (
                        <label className="room-compare">
                          直播声音
                          <select
                            aria-label="直播声音"
                            value={separateSound ? "separate" : "auto"}
                            onChange={(event) =>
                              void selectSoundRoute(
                                event.target.value === "separate",
                              )
                            }
                          >
                            <option value="auto">
                              {programOutput.needsLiveBus
                                ? "自动 · 当前音量需独立输出"
                                : "自动"}
                            </option>
                            <option value="separate">
                              独立输出 · 音色异常时试用
                            </option>
                          </select>
                        </label>
                      )}
                    {soundRouteFailed && (
                      <p role="status">无法切换声音输出，已保留原路径。</p>
                    )}
                    {playout && (
                      <label className="room-compare">
                        直播缓冲
                        <select
                          aria-label="直播缓冲"
                          value={playout}
                          onChange={(event) =>
                            selectPlayout(event.target.value as Playout)
                          }
                        >
                          <option value="auto">自动</option>
                          <option value="smooth">
                            平滑优先 · 目标 {smoothTargetMs} ms
                          </option>
                        </select>
                      </label>
                    )}
                    {playoutFailed && (
                      <p role="status">当前浏览器未能切换缓冲模式。</p>
                    )}
                    <dl className="room-readings">
                      <div>
                        <dt>实收编码</dt>
                        <dd>
                          {liveStats?.videoCodec === "H265"
                            ? "H.265"
                            : liveStats?.videoCodec === "H264"
                              ? "H.264"
                              : "—"}
                        </dd>
                      </div>
                      <div>
                        <dt>节目音频</dt>
                        <dd>{liveStats?.audioKbps?.toFixed(0) ?? "—"} kbps</dd>
                      </div>
                      <div>
                        <dt>音频丢包</dt>
                        <dd>
                          {liveStats?.audioLossPercent?.toFixed(2) ?? "—"}%
                        </dd>
                      </div>
                      <div>
                        <dt>音频补样</dt>
                        <dd>
                          {liveStats?.audioConcealmentPercent?.toFixed(2) ??
                            "—"}
                          %
                        </dd>
                      </div>
                      <div>
                        <dt>声音路径</dt>
                        <dd>
                          {programOutput.liveOutput === null
                            ? "—"
                            : programOutput.liveOutput === "native"
                              ? "原生"
                              : "独立"}
                        </dd>
                      </div>
                      <div>
                        <dt>新增停顿</dt>
                        <dd>{liveStats?.freezes ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>视频速率</dt>
                        <dd>
                          {liveStats?.bitrateMbps?.toFixed(2) ?? "—"} Mbps
                        </dd>
                      </div>
                      <div>
                        <dt>呈现帧率</dt>
                        <dd>
                          {liveStats?.renderedFramesPerSecond?.toFixed(0) ??
                            "—"}{" "}
                          fps
                        </dd>
                      </div>
                      <div>
                        <dt>解码帧率</dt>
                        <dd>
                          {liveStats?.decodedFramesPerSecond?.toFixed(0) ?? "—"}{" "}
                          fps
                        </dd>
                      </div>
                      <div>
                        <dt>视频丢包</dt>
                        <dd>
                          {liveStats?.packetLossPercent?.toFixed(2) ?? "—"}%
                        </dd>
                      </div>
                      <div>
                        <dt>RTT</dt>
                        <dd>{liveStats?.rttMs?.toFixed(0) ?? "—"} ms</dd>
                      </div>
                      <div>
                        <dt>抖动缓冲</dt>
                        <dd>
                          {liveStats?.jitterBufferMs?.toFixed(0) ?? "—"} ms
                        </dd>
                      </div>
                      {liveStats?.motion && (
                        <>
                          <div>
                            <dt>帧间隔 · 中位 / P99</dt>
                            <dd>
                              {liveStats.motion.medianMs.toFixed(1)} /{" "}
                              {liveStats.motion.p99Ms.toFixed(1)} ms
                            </dd>
                          </div>
                          <div>
                            <dt>时间戳 / 到达间隔 P99</dt>
                            <dd>
                              {liveStats.motion.sourceP99Ms?.toFixed(1) ?? "—"}{" "}
                              /{" "}
                              {liveStats.motion.arrivalP99Ms?.toFixed(1) ?? "—"}{" "}
                              ms
                            </dd>
                          </div>
                          <div>
                            <dt>近 {liveStats.motion.seconds} 秒 · 最长</dt>
                            <dd>{liveStats.motion.maxMs.toFixed(1)} ms</dd>
                          </div>
                          <div>
                            <dt>双帧 / 长间隔 / 漏回调</dt>
                            <dd>
                              {liveStats.motion.doubleIntervals} /{" "}
                              {liveStats.motion.longGaps} /{" "}
                              {liveStats.motion.skipped}
                            </dd>
                          </div>
                        </>
                      )}
                      <div>
                        <dt>单帧解码</dt>
                        <dd>{liveStats?.decodeMs?.toFixed(1) ?? "—"} ms</dd>
                      </div>
                      <div>
                        <dt>接收抖动</dt>
                        <dd>{liveStats?.jitterMs?.toFixed(1) ?? "—"} ms</dd>
                      </div>
                      <div>
                        <dt>协议</dt>
                        <dd>{liveStats?.protocol ?? "—"}</dd>
                      </div>
                    </dl>
                    <p>
                      抖动缓冲不等于端到端延时。
                      {liveQualityExplanation(liveReading, liveStats)}
                    </p>
                  </>
                )}
                {isHost &&
                  isVod &&
                  playbackReports?.reports.some(
                    ({ report }) => report.mode === "vod",
                  ) && (
                    <div className="room-endpoint-readings">
                      <h3>观看端状态</h3>
                      {playbackReports.reports
                        .filter(({ report }) => report.mode === "vod")
                        .map(({ memberId: id, nickname, report }) => (
                          <p key={id}>
                            <strong>{nickname}</strong>
                            <span>
                              REV {report.revision} · {report.state} ·{" "}
                              {report.positionSec?.toFixed(2) ?? "—"} s ·{" "}
                              {report.fps?.toFixed(0) ?? "—"} fps
                            </span>
                          </p>
                        ))}
                    </div>
                  )}
                <footer>
                  <span>
                    房间 {roomId.slice(0, 8)} · 版本 {snapshot?.revision ?? "—"}
                  </span>
                  <span>播放器版本 {PLAYER_BUILD.slice(0, 12)}</span>
                  <span>
                    同步锚点 {snapshot?.transport?.anchoredAtServerMs ?? "—"}
                  </span>
                  <span>会话保护 {roomCsrf ? "已启用" : "不可用"}</span>
                </footer>
              </section>
            </details>
          </div>
        </div>
        <DepartureDecisionDialog
          open={!away && Boolean(departurePrompt)}
          waiting={!hostControlsReady || pendingCommandCount > 0}
          currentTitle={snapshot?.media?.title ?? ""}
          targetTitle={departurePrompt?.activation.displayName ?? ""}
          coveredRatio={departurePrompt?.coveredRatio ?? null}
          returnFocus={activationTriggerRef.current}
          onDecision={decideDeparture}
          onCancel={cancelDeparture}
        />
      </main>
    </>
  );
}
function envelope(roomId: string, type: string, payload: unknown) {
  return { v: 1, type, id: uuidv7(), roomId, sentAtMs: Date.now(), payload };
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(Math.max(value, minimum), maximum);
}

function finiteSeconds(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function bufferedAhead(video: HTMLVideoElement): number {
  for (let index = 0; index < video.buffered.length; index += 1) {
    if (
      video.buffered.start(index) <= video.currentTime &&
      video.buffered.end(index) >= video.currentTime
    )
      return Math.max(0, video.buffered.end(index) - video.currentTime);
  }
  return 0;
}

function round(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function viewerHealthLabel(
  health: LiveViewerStats["health"] | undefined,
): string {
  return health === "good"
    ? "链路良好"
    : health === "degraded"
      ? "链路波动"
      : health === "poor"
        ? "链路较差"
        : "正在测量";
}

export function liveQualityExplanation(
  source: LiveStatus | undefined,
  viewer: LiveViewerStats | null,
): string {
  if (source?.sourceHealth === "poor" || source?.sourceHealth === "degraded")
    return "OBS 到服务器的上行指标显示波动，请结合实际编码输出和网络记录核对。";
  if (
    viewer?.packetLossPercent !== null &&
    viewer?.packetLossPercent !== undefined &&
    viewer.packetLossPercent > 1
  )
    return "当前观看端下行丢包较高；源端编码与上传情况仍需独立核对。";
  if (
    viewer?.renderedFramesPerSecond === 0 &&
    (viewer.decodedFramesPerSecond ?? 0) > 0
  )
    return "已解码但画面没有推进，请核对解码或渲染链路与浏览器播放状态。";
  if ((viewer?.jitterBufferMs ?? 0) >= 500)
    return "接收缓冲偏高，持续落后时可以重新连接节目。";
  if (
    viewer?.motion &&
    viewer.motion.seconds >= 6 &&
    viewer.motion.longGaps >= viewer.motion.seconds * 0.5
  ) {
    const m = viewer.motion;
    if ((m.sourceGaps ?? 0) >= m.longGaps / 2)
      return "帧间隔不均，视频时间戳也有跳步。请对照 OBS 采集帧率和丢包。";
    if ((m.arrivalGaps ?? 0) >= m.longGaps / 2 && m.sourceGaps !== null)
      return "帧间隔不均，收到视频帧的节奏也有波动。";
    return "画面呈现间隔不均，请对照解码耗时和设备负载。";
  }
  if ((viewer?.freezes ?? 0) > 0)
    return "本次采样检测到画面停顿，请对照其他观众的帧率排查。";
  if (
    !viewer ||
    viewer.health === "unknown" ||
    !source ||
    source.sourceHealth === "unknown"
  )
    return "指标不足，尚不能判断卡顿环节；缺失值不代表正常。";
  return "";
}
