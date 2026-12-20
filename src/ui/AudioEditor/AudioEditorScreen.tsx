import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, LayoutDashboard, Settings } from "lucide-react";
import {
  UndoStack,
  setTrackMutedCommand,
  setTrackSoloCommand,
  setTrackVolumeCommand,
  type Edl,
  type EdlCommand,
} from "../../audioEditor/edl";
import {
  applyPitchAndSpeed,
  applyTrackSetup,
  changePitch,
  clipPitch,
  clipSpeedPercent,
  copySelection,
  cutSelection,
  deleteSelection,
  deleteTrack,
  duplicateSelection,
  duplicateTrack,
  editCommand,
  isStretchOutOfQualityRange,
  joinCheck,
  joinClips,
  pasteClipboard,
  renameClip,
  renameTrack,
  rippleDeleteSelection,
  selectAllClips,
  setClipSelection,
  setTrackSampleFormat,
  setTrackSampleRate,
  silenceSelection,
  splitAtFrames,
  trimToSelection,
  type ClipPitchSpeedSettings,
  type EdlClipboard,
  type EditTransform,
} from "../../audioEditor/editing";
import { projectDurationFrames } from "../../audioEditor/project";
import {
  DEFAULT_PROJECT_SAMPLE_RATE,
  frameToPixelInView,
  pixelsPerSecondToFramesPerPixel,
  secondsToFrames,
  zoomFramesPerPixelByFactor,
  type Frame,
  type FrameTimelineView,
} from "../../audioEditor/timeline";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import { linearPeakToDb } from "../../audioEditor/meterScale";
import { matchEditorShortcut } from "../../audioEditor/shortcuts";
import {
  audioEditorWorkspaceId,
  formatEpisodeFileName,
  loadDashboardSettings,
  loadEditorSettings,
  normalizeDashboardSettings,
  resolveWorkspaceRetentionSeconds,
  saveDashboardSettings,
  saveEditorSettings,
  type DashboardSettings,
  type EditorSettings,
} from "../../audioEditor/settings";
import {
  createSampleEdl,
  SAMPLE_PLAYHEAD_SECONDS,
} from "../../audioEditor/sampleProject";
import {
  AUDIO_DOWNLOAD_CHUNK_SIZE,
  SourceDownloadSession,
  type SourceMeta,
} from "../../audioEditor/driveDownload";
import {
  buildPeaksStep,
  chunkForFrame,
  decodeChunk,
  discardExport,
  disposeEditor,
  engineConfigure,
  engineDeviceInfo,
  enginePause,
  enginePlay,
  engineSeek,
  engineState,
  engineUpdateTracks,
  enterEditorWorkspace,
  openSource,
  prepareSource,
  renderExport,
  setWorkspaceRetention,
  syncSourceRefs,
  type OpenSourceInfo,
  type SourceRefCount,
} from "../../audioEditor/native";
import {
  checkSourceOnDrive,
  createProjectDocument,
  loadProjectDocument,
  projectDocumentToState,
  ProjectStoreError,
  saveProjectDocument,
} from "../../audioEditor/projectStore";
import { PitchSpeedDialog } from "./PitchSpeedDialog";
import { ResampleTrackDialog } from "./ResampleTrackDialog";
import { buildEngineConfig, buildEpisodeEdl } from "../../audioEditor/project";
import {
  buildExportRenderRequest,
  proposeDashboardSettingsFromFormat,
} from "../../audioEditor/exportOptions";
import { exportArtifactToDrive } from "../../audioEditor/exportFlow";
import {
  dispatchEpisodeStatus,
  getEpisodeStatus,
} from "../../audioEditor/episodeStatus";
import { UploadConflictDialog } from "../MainContent/components/upload/UploadConflictDialog";
import type {
  EpisodeDriveFile,
  EpisodeEntry,
} from "../../audioEditor/episodeScan";
import { getValidToken } from "../../utils/tokenRefresh";
import { captureError } from "../../utils/errorLog";
import {
  showErrorToast,
  showInfoToast,
  showSuccessToast,
} from "../../utils/simpleToast";
import { AudioEditorWorkspace } from "./AudioEditorWorkspace";
import { AudioEditorDashboard } from "./AudioEditorDashboard";
import { EditorSettingsDialog } from "./EditorSettingsDialog";
import { RetentionNoticeDialog } from "./RetentionNoticeDialog";
import { WorkspaceReimportDialog } from "./WorkspaceReimportDialog";
import type { SourceRuntimeInfo } from "./waveformDrawing";
import type { WaveformSelection } from "./WaveformLanes";

const INITIAL_PIXELS_PER_SECOND = 80;
const ZOOM_IN_FACTOR = 1.25;
const ZOOM_OUT_FACTOR = 0.8;
const ENGINE_POLL_INTERVAL_MS = 200;
const ENGINE_FIRST_POLL_DELAY_MS = 120;
const PEAK_BUILD_BATCH = 4;
const AUTOSAVE_DEBOUNCE_MS = 400;

// Editable content fingerprint: volumeDb is monitoring-only, and selection /
// playhead / view live outside this projection.
function editableContentSignature(edl: Edl): string {
  return JSON.stringify(
    {
      sampleRate: edl.sampleRate,
      tracks: edl.tracks.map((track) => ({ ...track, volumeDb: 0 })),
      clips: edl.clips,
    },
    (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value,
  );
}

interface ExportBaseline {
  signature: string;
  clean: boolean;
}
const EMPTY_TRACK_LEVELS: Record<string, number> = {};

interface AudioEditorScreenProps {
  /** Export hook; the real Drive/export pipeline is wired in a later phase. */
  onExport?: () => void;
  token?: string | null;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function toSourceMeta(file: EpisodeDriveFile): SourceMeta {
  return {
    fileId: file.id,
    name: file.name,
    sizeBytes: file.sizeBytes,
    md5: file.md5,
  };
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function headerChunksFor(name: string, chunkCount: number): number[] {
  const chunks = [0];
  if (/\.(m4a|mp4)$/i.test(name) && chunkCount > 1) {
    chunks.push(chunkCount - 1);
  }
  return chunks;
}

function sourceRefsForEdl(edl: Edl): SourceRefCount[] {
  const counts = new Map<string, number>();
  for (const clip of edl.clips) {
    if (!clip.sourceId) continue;
    counts.set(clip.sourceId, (counts.get(clip.sourceId) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sourceId, count]) => ({ sourceId, count }));
}

interface RestoreSourceOptions {
  expected?: { md5: string; sizeBytes: number };
  verifyDrive?: boolean;
}

interface RestoreSourceOutcome {
  ok: boolean;
  error?: string;
}

interface ReimportState {
  status: "loading" | "error";
  percent: number;
  error: string | null;
}

export function AudioEditorScreen({ onExport, token }: AudioEditorScreenProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const [edl, setEdl] = useState<Edl>(createSampleEdl);
  const [undoStack] = useState(() => new UndoStack());
  const [isDashboardOpen, setIsDashboardOpen] = useState(false);
  const [currentEpisode, setCurrentEpisode] = useState<number | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [trackLevelsDb, setTrackLevelsDb] =
    useState<Record<string, number>>(EMPTY_TRACK_LEVELS);
  const [view, setView] = useState<FrameTimelineView>(() => ({
    framesPerPixel: pixelsPerSecondToFramesPerPixel(
      INITIAL_PIXELS_PER_SECOND,
      DEFAULT_PROJECT_SAMPLE_RATE,
    ),
    viewStartFrame: 0n,
  }));
  const [selection, setSelection] = useState<WaveformSelection | null>(null);
  const [splitToolActive, setSplitToolActive] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{
    clipId: string;
    value: string;
  } | null>(null);
  const [pitchSpeedTarget, setPitchSpeedTarget] = useState<{
    clipIds: string[];
    clipLabel: string;
    initial: ClipPitchSpeedSettings;
  } | null>(null);
  const [trackRenameTarget, setTrackRenameTarget] = useState<{
    trackId: string;
    value: string;
  } | null>(null);
  const [resampleTrackTarget, setResampleTrackTarget] = useState<{
    trackId: string;
    trackName: string;
    currentRate: number;
  } | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [reimportState, setReimportState] = useState<ReimportState | null>(
    null,
  );
  const [retentionNoticeOpen, setRetentionNoticeOpen] = useState(false);
  const [autosaveReady, setAutosaveReady] = useState(false);
  const [playheadFrame, setPlayheadFrame] = useState<Frame>(() =>
    secondsToFrames(SAMPLE_PLAYHEAD_SECONDS, DEFAULT_PROJECT_SAMPLE_RATE),
  );
  const [sources, setSources] = useState<Record<string, OpenSourceInfo>>({});
  const [waveformVersion, setWaveformVersion] = useState(0);
  const [loadingStatus, setLoadingStatus] = useState<string | null>(null);
  const [projectReady, setProjectReady] = useState(false);
  const [loadMetrics, setLoadMetrics] = useState<{
    audioReadyMs?: number;
    waveformReadyMs?: number;
  }>({});
  const [editorSettings, setEditorSettings] =
    useState<EditorSettings>(loadEditorSettings);
  const [dashboardSettings, setDashboardSettings] = useState<DashboardSettings>(
    loadDashboardSettings,
  );

  const editorSettingsRef = useRef(editorSettings);
  const edlRef = useRef(edl);
  const viewRef = useRef(view);
  const selectionRef = useRef(selection);
  const projectReadyRef = useRef(projectReady);
  const isPlayingRef = useRef(isPlaying);
  const playheadRef = useRef<Frame>(playheadFrame);
  const viewportWidthRef = useRef(900);
  const sourcesRef = useRef<Record<string, OpenSourceInfo>>({});
  const dashboardSettingsRef = useRef(dashboardSettings);
  useEffect(() => {
    edlRef.current = edl;
  }, [edl]);
  useEffect(() => {
    dashboardSettingsRef.current = dashboardSettings;
  }, [dashboardSettings]);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);
  useEffect(() => {
    projectReadyRef.current = projectReady;
  }, [projectReady]);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);
  useEffect(() => {
    sourcesRef.current = sources;
  }, [sources]);
  const sessionsRef = useRef<SourceDownloadSession[]>([]);
  const episodeNumberRef = useRef<number | null>(null);
  const exportBusyRef = useRef(false);
  const clipboardRef = useRef<EdlClipboard>({ items: [] });
  const loadAbortRef = useRef<AbortController | null>(null);
  const enginePollRef = useRef<{
    basePosition: number;
    at: number;
    playing: boolean;
    endFrame: number;
    sampleRate: number;
  } | null>(null);
  const loadedAtRef = useRef<number>(0);
  const audioReadyAtRef = useRef<number | null>(null);
  const waveformDoneRef = useRef<Set<string>>(new Set());
  const waveformStartAtRef = useRef<number>(0);
  const buildQueueRef = useRef<Map<string, number[]>>(new Map());
  const buildBusyRef = useRef<Set<string>>(new Set());
  const sourceMetasRef = useRef<Record<string, SourceMeta>>({});
  const lastSourceRefsKeyRef = useRef("");
  const restoringSourcesRef = useRef<Set<string>>(new Set());
  const sourceRefsChainRef = useRef<Promise<void>>(Promise.resolve());
  const restoringProjectRef = useRef(false);
  const restoreStartedRef = useRef(false);
  const activeProjectRef = useRef(false);
  const autosaveReadyRef = useRef(false);
  const autosaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const exportBaselineRef = useRef<ExportBaseline | null>(null);
  const reimportBlockingRef = useRef(false);
  const reimportRunRef = useRef<(() => Promise<void>) | null>(null);

  const sourceRuntime = useMemo(() => toSourceRuntime(sources), [sources]);

  const resolveAccessToken = useCallback(
    async (force: boolean): Promise<string | null> => {
      try {
        const fresh = await getValidToken(force);
        if (fresh) return fresh;
      } catch {
        // fall through to prop token for non-refresh calls
      }
      if (!force && token) return token;
      return null;
    },
    [token],
  );

  useEffect(() => {
    autosaveReadyRef.current = autosaveReady;
  }, [autosaveReady]);

  useEffect(() => {
    editorSettingsRef.current = editorSettings;
  }, [editorSettings]);

  // Keep the backend TTL policy in sync with the persisted editor setting.
  useEffect(() => {
    void setWorkspaceRetention(
      resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
    ).catch((err: unknown) => {
      void captureError({
        level: "warn",
        source: "audioEditorCache",
        message: `workspace-retention-sync-failed: ${err instanceof Error ? err.message : "unknown"}`,
      });
    });
  }, [
    editorSettings.workspaceRetention,
    editorSettings.workspaceRetentionCustomSeconds,
  ]);

  const updateEditorSettings = (next: EditorSettings) => {
    editorSettingsRef.current = next;
    setEditorSettings(next);
    saveEditorSettings(next);
  };

  const maybeShowRetentionNotice = useCallback(() => {
    const current = editorSettingsRef.current;
    if (
      !current.workspaceRetentionTouched &&
      !current.workspaceRetentionNoticeDismissed
    ) {
      setRetentionNoticeOpen(true);
    }
  }, []);

  const closeRetentionNotice = (dontShowAgain: boolean) => {
    setRetentionNoticeOpen(false);
    const current = editorSettingsRef.current;
    const next = {
      ...current,
      workspaceRetentionNoticeDismissed: dontShowAgain,
    };
    editorSettingsRef.current = next;
    setEditorSettings(next);
    saveEditorSettings(next);
  };

  const updateDashboardSettings = (patch: Partial<DashboardSettings>) => {
    const next = { ...dashboardSettings, ...patch };
    setDashboardSettings(next);
    saveDashboardSettings(next);
  };

  const prioritizeDownloadsAt = useCallback((timelineFrame: number) => {
    if (!projectReadyRef.current) return;
    const currentEdl = edlRef.current;
    const seen = new Set<string>();
    for (const track of currentEdl.tracks) {
      if (!track.format) continue;
      const clip = currentEdl.clips.find((c) => c.trackId === track.id);
      if (!clip?.sourceId || seen.has(clip.sourceId)) continue;
      seen.add(clip.sourceId);
      const sourceFrame = Math.max(
        0,
        Math.round(
          ((timelineFrame -
            Number(clip.startFrame) +
            Number(clip.offsetFrames)) *
            track.format.sampleRate) /
            currentEdl.sampleRate,
        ),
      );
      void chunkForFrame(clip.sourceId, sourceFrame)
        .then((chunkIndex) => {
          for (const session of sessionsRef.current) {
            if (session.meta.fileId === clip.sourceId) {
              session.prioritizeChunk(chunkIndex);
              session.prioritizeChunk(chunkIndex + 1);
            }
          }
        })
        .catch(() => undefined);
    }
  }, []);

  const getPlayheadFrame = useCallback((): Frame => {
    const poll = enginePollRef.current;
    if (poll && poll.playing && projectReadyRef.current) {
      const elapsedMs = performance.now() - poll.at;
      const frame = poll.basePosition + (elapsedMs / 1000) * poll.sampleRate;
      return BigInt(Math.max(0, Math.min(poll.endFrame, Math.round(frame))));
    }
    return playheadRef.current;
  }, []);

  const pauseRealPlayback = useCallback(async () => {
    const current = getPlayheadFrame();
    playheadRef.current = current;
    setPlayheadFrame(current);
    enginePollRef.current = null;
    setTrackLevelsDb(EMPTY_TRACK_LEVELS);
    setIsPlaying(false);
    try {
      await enginePause();
    } catch (err) {
      void captureError({
        level: "warn",
        source: "audioEditorPlayback",
        message: `pause-failed: ${err instanceof Error ? err.message : "unknown"}`,
      });
    }
  }, [getPlayheadFrame]);

  const startRealPlayback = useCallback(async () => {
    const currentEdl = edlRef.current;
    const sel = selectionRef.current;
    const projectEnd = Number(projectDurationFrames(currentEdl));
    // Space plays the selection when one exists, otherwise from playhead.
    const start = sel ? Number(sel.startFrame) : Number(playheadRef.current);
    const end = sel ? Number(sel.endFrame) : projectEnd;
    if (end <= start) return;
    try {
      await engineConfigure(buildEngineConfig(currentEdl));
      await enginePlay(start, end);
      enginePollRef.current = {
        basePosition: start,
        at: performance.now(),
        playing: true,
        endFrame: end,
        sampleRate: currentEdl.sampleRate,
      };
      setTrackLevelsDb(EMPTY_TRACK_LEVELS);
      setIsPlaying(true);
      prioritizeDownloadsAt(start);
    } catch (err) {
      enginePollRef.current = null;
      setIsPlaying(false);
      void captureError({
        level: "warn",
        source: "audioEditorPlayback",
        message: `play-failed: ${err instanceof Error ? err.message : "unknown"}`,
      });
      showErrorToast("Cannot start audio playback");
    }
  }, [prioritizeDownloadsAt]);

  const togglePlayback = useCallback(() => {
    if (reimportBlockingRef.current) return;
    if (!projectReadyRef.current) {
      setIsPlaying((playing) => !playing);
      return;
    }
    if (isPlayingRef.current) {
      void pauseRealPlayback();
    } else {
      void startRealPlayback();
    }
  }, [pauseRealPlayback, startRealPlayback]);

  const handleSeek = useCallback(
    (frame: Frame) => {
      if (reimportBlockingRef.current) return;
      const currentEdl = edlRef.current;
      const maxFrame = projectReadyRef.current
        ? projectDurationFrames(currentEdl)
        : secondsToFrames(20, currentEdl.sampleRate);
      const clamped = frame > maxFrame ? maxFrame : frame;
      playheadRef.current = clamped;
      setPlayheadFrame(clamped);
      if (!projectReadyRef.current) return;
      const end = Number(projectDurationFrames(currentEdl));
      if (isPlayingRef.current) {
        enginePollRef.current = {
          basePosition: Number(clamped),
          at: performance.now(),
          playing: true,
          endFrame: end,
          sampleRate: currentEdl.sampleRate,
        };
      }
      void engineSeek(Number(clamped)).catch((err: unknown) => {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `seek-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
      });
      prioritizeDownloadsAt(Number(clamped));
      const chunkIndex = Math.floor(Number(clamped) / currentEdl.sampleRate);
      for (const sourceId of Object.keys(sourcesRef.current)) {
        void decodeChunk(sourceId, chunkIndex).catch(() => undefined);
      }
    },
    [prioritizeDownloadsAt],
  );

  const syncEpisodeStatusForEdl = useCallback((next: Edl) => {
    const episode = episodeNumberRef.current;
    if (episode === null) return;
    const baseline = exportBaselineRef.current;
    if (
      baseline !== null &&
      editableContentSignature(next) === baseline.signature
    ) {
      if (baseline.clean) dispatchEpisodeStatus(episode, "REVERT");
      return;
    }
    dispatchEpisodeStatus(episode, "EDIT");
  }, []);

  const runCommand = useCallback(
    (command: EdlCommand, countsAsEdit: boolean = true) => {
      if (reimportBlockingRef.current) return;
      try {
        const next = undoStack.execute(edlRef.current, command);
        edlRef.current = next;
        setEdl(next);
        if (countsAsEdit) syncEpisodeStatusForEdl(next);
      } catch (err) {
        void captureError({
          level: "warn",
          source: "audioEditorEdit",
          message: `command-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
        showErrorToast("Edit failed: invalid edit state");
      }
    },
    [syncEpisodeStatusForEdl, undoStack],
  );

  const applyEdit = useCallback(
    (label: string, transform: EditTransform) => {
      if (reimportBlockingRef.current) return;
      if (isPlayingRef.current) {
        void pauseRealPlayback();
      }
      try {
        const command = editCommand(`edit:${label}`, label, transform);
        const next = undoStack.execute(edlRef.current, command);
        edlRef.current = next;
        setEdl(next);
        syncEpisodeStatusForEdl(next);
        if (
          (label === "Stretch clip" || label === "Pitch and speed") &&
          next.clips.some(
            (clip) =>
              Math.abs((clip.stretch ?? 1) - 1) > 1e-6 &&
              isStretchOutOfQualityRange(clip),
          )
        ) {
          showInfoToast("Stretch outside 0.5×–2× may reduce audio quality");
        }
      } catch (err) {
        void captureError({
          level: "warn",
          source: "audioEditorEdit",
          message: `edit-failed: ${label}: ${err instanceof Error ? err.message : "unknown"}`,
        });
        showErrorToast("Edit failed: invalid edit state");
      }
    },
    [pauseRealPlayback, syncEpisodeStatusForEdl, undoStack],
  );

  const handleSelectClips = useCallback(
    (clipIds: string[], trackId?: string) => {
      if (reimportBlockingRef.current) return;
      if (clipIds.length > 0 && selectionRef.current !== null) {
        selectionRef.current = null;
        setSelection(null);
      }
      const next = setClipSelection(edlRef.current, clipIds, trackId);
      edlRef.current = next;
      setEdl(next);
    },
    [],
  );

  const handleSelectionChange = useCallback(
    (next: WaveformSelection | null) => {
      if (reimportBlockingRef.current) return;
      selectionRef.current = next;
      setSelection(next);
    },
    [],
  );

  const clearTimeSelection = useCallback(() => {
    if (selectionRef.current === null) return;
    selectionRef.current = null;
    setSelection(null);
  }, []);

  const schedulePeakBuild = useCallback((sourceId: string): void => {
    const schedule = (id: string): void => {
      if (buildBusyRef.current.has(id)) return;
      buildBusyRef.current.add(id);
      void (async () => {
        try {
          while (!loadAbortRef.current?.signal.aborted) {
            const queue = buildQueueRef.current.get(id) ?? [];
            if (queue.length === 0) break;
            const batch = queue.splice(0, PEAK_BUILD_BATCH);
            buildQueueRef.current.set(id, queue);
            const progress = await buildPeaksStep(id, batch);
            setWaveformVersion((v) => v + 1);
            if (progress.fullyReady) {
              waveformDoneRef.current.add(id);
            }
          }
        } catch (err) {
          void captureError({
            level: "warn",
            source: "audioEditorWaveform",
            message: `peaks-build-failed: ${err instanceof Error ? err.message : "unknown"}`,
          });
        } finally {
          buildBusyRef.current.delete(id);
          const remaining = buildQueueRef.current.get(id) ?? [];
          if (remaining.length > 0 && !loadAbortRef.current?.signal.aborted) {
            schedule(id);
          }
        }
        const expectedSources = Object.keys(sourcesRef.current);
        if (
          expectedSources.length > 0 &&
          expectedSources.every((sid) => waveformDoneRef.current.has(sid))
        ) {
          const elapsed = Math.round(
            performance.now() - waveformStartAtRef.current,
          );
          setLoadMetrics((prev) =>
            prev.waveformReadyMs === undefined
              ? { ...prev, waveformReadyMs: elapsed }
              : prev,
          );
        }
      })();
    };
    schedule(sourceId);
  }, []);

  const restoreSource = useCallback(
    async (
      meta: SourceMeta,
      options?: RestoreSourceOptions,
    ): Promise<RestoreSourceOutcome> => {
      const sourceId = meta.fileId;
      if (restoringSourcesRef.current.has(sourceId)) {
        return { ok: false, error: `${meta.name}: already loading` };
      }
      restoringSourcesRef.current.add(sourceId);
      let session: SourceDownloadSession | null = null;
      try {
        if (options?.verifyDrive) {
          const accessToken = await resolveAccessToken(false);
          if (!accessToken) {
            return {
              ok: false,
              error: `${meta.name}: sign in to Google Drive to reload sources`,
            };
          }
          const expected = options.expected ?? {
            md5: meta.md5,
            sizeBytes: meta.sizeBytes,
          };
          const check = await checkSourceOnDrive(
            {
              id: sourceId,
              name: meta.name,
              sizeBytes: expected.sizeBytes,
              md5: expected.md5,
            },
            accessToken,
          );
          if (check.status === "missing") {
            return { ok: false, error: `${meta.name} was deleted on Drive` };
          }
          if (check.status === "changed") {
            return { ok: false, error: `${meta.name} changed on Drive` };
          }
          if (check.status === "unverified") {
            return { ok: false, error: `${meta.name}: ${check.message}` };
          }
        }
        sessionsRef.current = sessionsRef.current.filter(
          (existing) => existing.meta.fileId !== sourceId,
        );
        session = new SourceDownloadSession(
          meta,
          {
            getToken: resolveAccessToken,
            onChunkDone: (idx) => {
              const queue = buildQueueRef.current.get(sourceId) ?? [];
              queue.push(idx);
              buildQueueRef.current.set(sourceId, queue);
              setWaveformVersion((v) => v + 1);
              schedulePeakBuild(sourceId);
            },
          },
          AUDIO_DOWNLOAD_CHUNK_SIZE,
        );
        sessionsRef.current = [...sessionsRef.current, session];
        const prepared = await session.ensurePrepared();
        const run = session.start();
        await session.waitForChunks(
          headerChunksFor(meta.name, prepared.chunkCount),
        );
        if (session.isCancelled()) {
          return { ok: false, error: `${meta.name}: cancelled` };
        }
        const info = await openSource(sourceId);
        if (
          options?.expected &&
          (info.md5.toLowerCase() !== options.expected.md5.toLowerCase() ||
            info.sizeBytes !== options.expected.sizeBytes)
        ) {
          session.cancel();
          sessionsRef.current = sessionsRef.current.filter(
            (existing) => existing !== session,
          );
          return { ok: false, error: `${meta.name} changed on Drive` };
        }
        sourcesRef.current = { ...sourcesRef.current, [sourceId]: info };
        lastSourceRefsKeyRef.current = "";
        setSources(sourcesRef.current);
        await run.catch(() => undefined);
        return { ok: true };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "unknown";
        void captureError({
          level: "warn",
          source: "audioEditorCache",
          message: `restore-source-failed (${sourceId}): ${message}`,
        });
        if (session) {
          session.cancel();
          sessionsRef.current = sessionsRef.current.filter(
            (existing) => existing !== session,
          );
        }
        return { ok: false, error: `${meta.name}: ${message}` };
      } finally {
        restoringSourcesRef.current.delete(sourceId);
      }
    },
    [resolveAccessToken, schedulePeakBuild],
  );

  // Serialize ref sync calls so rapid edits arrive at the backend in order.
  const queueSourceRefsSync = useCallback(
    (
      refs: readonly SourceRefCount[],
      handleMissing: boolean,
    ): Promise<void> => {
      const next = sourceRefsChainRef.current
        .catch(() => undefined)
        .then(async () => {
          try {
            const result = await syncSourceRefs(refs);
            if (!handleMissing) return;
            for (const sourceId of result.missing) {
              const meta = sourceMetasRef.current[sourceId];
              if (meta) void restoreSource(meta);
            }
          } catch (err: unknown) {
            void captureError({
              level: "warn",
              source: "audioEditorCache",
              message: `source-refs-sync-failed: ${err instanceof Error ? err.message : "unknown"}`,
            });
          }
        });
      sourceRefsChainRef.current = next;
      return next;
    },
    [restoreSource],
  );

  const handleOpenEpisode = async (
    entry: EpisodeEntry,
    files: { source: EpisodeDriveFile; dub: EpisodeDriveFile },
  ): Promise<void> => {
    if (reimportBlockingRef.current) return;
    loadAbortRef.current?.abort();
    for (const session of sessionsRef.current) session.cancel();
    sessionsRef.current = [];
    buildQueueRef.current.clear();
    buildBusyRef.current.clear();
    waveformDoneRef.current.clear();
    restoringSourcesRef.current.clear();
    enginePollRef.current = null;
    setIsPlaying(false);
    setProjectReady(false);
    projectReadyRef.current = false;
    setCurrentEpisode(null);
    // Switch project: leave old workspace (TTL starts) and stop its engine.
    try {
      await disposeEditor(
        resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
      );
    } catch {
      // First load has no engine/source state yet.
    }
    const workspaceId = audioEditorWorkspaceId(
      `episode-${String(entry.episode)}`,
    );
    try {
      await enterEditorWorkspace(
        workspaceId,
        resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
      );
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: "audioEditorCache",
        message: `workspace-enter-failed (${workspaceId}): ${err instanceof Error ? err.message : "unknown"}`,
      });
    }
    sourcesRef.current = {};
    setSources({});
    setWaveformVersion((v) => v + 1);

    const controller = new AbortController();
    loadAbortRef.current = controller;
    const startedAt = performance.now();
    loadedAtRef.current = startedAt;
    waveformStartAtRef.current = startedAt;
    audioReadyAtRef.current = null;
    setLoadMetrics({});
    setIsDashboardOpen(false);
    setProjectError(null);
    setAutosaveReady(false);
    autosaveReadyRef.current = false;
    activeProjectRef.current = false;
    setPitchSpeedTarget(null);
    setTrackRenameTarget(null);
    setResampleTrackTarget(null);
    setLoadingStatus(`Loading episode ${String(entry.episode)}…`);

    const resolveToken = async (force: boolean) => resolveAccessToken(force);

    try {
      const accessToken = await resolveToken(false);
      if (!accessToken) {
        throw new Error("Sign in to Google Drive to load episodes");
      }
      const sourceMeta = toSourceMeta(files.source);
      const dubMeta = toSourceMeta(files.dub);
      sourceMetasRef.current = {
        [sourceMeta.fileId]: sourceMeta,
        [dubMeta.fileId]: dubMeta,
      };
      // Register the clip reference count before downloading so the source
      // cache cannot LRU-evict files while they are being loaded.
      const earlyRefs = [
        { sourceId: sourceMeta.fileId, count: 1 },
        { sourceId: dubMeta.fileId, count: 1 },
      ].sort((a, b) => a.sourceId.localeCompare(b.sourceId));
      await queueSourceRefsSync(earlyRefs, false);
      if (isSignalAborted(controller.signal)) return;
      const onChunkDone = (sourceId: string) => (idx: number) => {
        const queue = buildQueueRef.current.get(sourceId) ?? [];
        queue.push(idx);
        buildQueueRef.current.set(sourceId, queue);
        setWaveformVersion((v) => v + 1);
        schedulePeakBuild(sourceId);
      };
      const sourceSession = new SourceDownloadSession(
        sourceMeta,
        {
          getToken: resolveToken,
          onChunkDone: onChunkDone(sourceMeta.fileId),
        },
        AUDIO_DOWNLOAD_CHUNK_SIZE,
      );
      const dubSession = new SourceDownloadSession(
        dubMeta,
        {
          getToken: resolveToken,
          onChunkDone: onChunkDone(dubMeta.fileId),
        },
        AUDIO_DOWNLOAD_CHUNK_SIZE,
      );
      sessionsRef.current = [sourceSession, dubSession];

      const [srcPrepared, dubPrepared] = await Promise.all([
        sourceSession.ensurePrepared(),
        dubSession.ensurePrepared(),
      ]);
      if (isSignalAborted(controller.signal)) return;
      const sourceRun = sourceSession.start();
      const dubRun = dubSession.start();
      await Promise.all([
        sourceSession.waitForChunks(
          headerChunksFor(files.source.name, srcPrepared.chunkCount),
        ),
        dubSession.waitForChunks(
          headerChunksFor(files.dub.name, dubPrepared.chunkCount),
        ),
      ]);
      if (isSignalAborted(controller.signal)) return;

      setLoadingStatus("Reading metadata…");
      let sourceInfo: OpenSourceInfo;
      let dubInfo: OpenSourceInfo;
      try {
        [sourceInfo, dubInfo] = await Promise.all([
          openSource(sourceMeta.fileId),
          openSource(dubMeta.fileId),
        ]);
      } catch (firstErr) {
        // Header chunk may not cover a trailing moov: fall back to waiting
        // for the rest of the file before retrying metadata once.
        await Promise.all([sourceRun, dubRun]);
        if (isSignalAborted(controller.signal)) return;
        if (sourceSession.getFailure() || dubSession.getFailure()) {
          throw (
            sourceSession.getFailure() ?? dubSession.getFailure() ?? firstErr
          );
        }
        [sourceInfo, dubInfo] = await Promise.all([
          openSource(sourceMeta.fileId),
          openSource(dubMeta.fileId),
        ]);
      }
      if (isSignalAborted(controller.signal)) return;

      const device = await engineDeviceInfo().catch(() => null);
      const projectSampleRate =
        device?.sampleRate || DEFAULT_PROJECT_SAMPLE_RATE;
      const nextEdl = buildEpisodeEdl({
        episode: entry.episode,
        sourceFile: files.source,
        dubFile: files.dub,
        sourceInfo,
        dubInfo,
        projectSampleRate,
        mismatchHandling: dashboardSettingsRef.current.mismatchHandling,
      });
      const dubFormat = {
        format: dubInfo.format,
        channels: dubInfo.channels,
        sampleRate: dubInfo.sampleRate,
        bitDepth: dubInfo.bitDepth,
        durationFrames: BigInt(dubInfo.durationFrames),
        sizeBytes: dubInfo.sizeBytes,
        md5: dubInfo.md5,
      };
      setDashboardSettings((prev) => {
        const next = proposeDashboardSettingsFromFormat(prev, dubFormat);
        dashboardSettingsRef.current = next;
        saveDashboardSettings(next);
        return next;
      });
      const nextSources: Record<string, OpenSourceInfo> = {
        [sourceInfo.sourceId]: sourceInfo,
        [dubInfo.sourceId]: dubInfo,
      };
      sourcesRef.current = nextSources;
      setSources(nextSources);
      lastSourceRefsKeyRef.current = "";
      setEdl(nextEdl);
      edlRef.current = nextEdl;
      episodeNumberRef.current = entry.episode;
      undoStack.clear();
      clipboardRef.current = { items: [] };
      setSplitToolActive(false);
      setRenameTarget(null);
      selectionRef.current = null;
      setSelection(null);
      setView({
        framesPerPixel: pixelsPerSecondToFramesPerPixel(
          INITIAL_PIXELS_PER_SECOND,
          projectSampleRate,
        ),
        viewStartFrame: 0n,
      });
      playheadRef.current = 0n;
      setPlayheadFrame(0n);

      if (sourceInfo.peaksCached)
        waveformDoneRef.current.add(sourceInfo.sourceId);
      if (dubInfo.peaksCached) waveformDoneRef.current.add(dubInfo.sourceId);

      setLoadingStatus("Preparing playback…");
      try {
        await engineConfigure(buildEngineConfig(nextEdl));
        if (!isSignalAborted(controller.signal)) {
          setProjectReady(true);
          projectReadyRef.current = true;
        }
      } catch (err) {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `engine-configure-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
        showErrorToast("Audio output device unavailable");
      }

      const srcChunks = srcPrepared.doneChunks;
      const dubChunks = dubPrepared.doneChunks;
      const seedBuild = (sourceId: string, done: number[]) => {
        if (done.length === 0 && !sourceSession.isComplete()) return;
        const allDone =
          sourceSession.meta.fileId === sourceId
            ? sourceSession.getDoneChunks()
            : dubSession.getDoneChunks();
        const queue = buildQueueRef.current.get(sourceId) ?? [];
        for (const idx of allDone) if (!queue.includes(idx)) queue.push(idx);
        buildQueueRef.current.set(sourceId, queue);
        schedulePeakBuild(sourceId);
      };
      seedBuild(sourceInfo.sourceId, srcChunks);
      seedBuild(dubInfo.sourceId, dubChunks);

      await Promise.all([
        decodeChunk(sourceInfo.sourceId, 0).catch(() => false),
        decodeChunk(dubInfo.sourceId, 0).catch(() => false),
      ]);
      if (isSignalAborted(controller.signal)) return;
      audioReadyAtRef.current = performance.now();
      const audioMs = Math.round(audioReadyAtRef.current - loadedAtRef.current);
      setLoadMetrics((prev) => ({ ...prev, audioReadyMs: audioMs }));
      setLoadingStatus(null);
      activeProjectRef.current = true;
      autosaveReadyRef.current = true;
      setAutosaveReady(true);
      setCurrentEpisode(entry.episode);
      exportBaselineRef.current = {
        signature: editableContentSignature(nextEdl),
        clean: true,
      };
      // Defer past the dashboard unmount triggered when the episode opens.
      const openedEpisode = entry.episode;
      setTimeout(() => {
        dispatchEpisodeStatus(openedEpisode, "OPEN");
      }, 0);
    } catch (err) {
      if (isSignalAborted(controller.signal)) return;
      const message = err instanceof Error ? err.message : String(err);
      void captureError({
        level: "warn",
        source: "audioEditorLoad",
        message: `episode-load-failed: ${message}`,
      });
      setLoadingStatus(null);
      showErrorToast(`Could not load episode: ${message}`);
      for (const session of sessionsRef.current) session.cancel();
    }
  };

  const restoreSavedProject = useCallback(async (): Promise<void> => {
    if (restoringProjectRef.current) return;
    restoringProjectRef.current = true;
    try {
      let outcome;
      try {
        outcome = await loadProjectDocument();
      } catch (err) {
        if (
          err instanceof ProjectStoreError &&
          err.code === "project_unavailable"
        ) {
          return;
        }
        throw err;
      }
      if (outcome.status === "none") return;
      const doc = outcome.doc;
      const state = projectDocumentToState(doc);

      loadAbortRef.current?.abort();
      for (const session of sessionsRef.current) session.cancel();
      sessionsRef.current = [];
      buildQueueRef.current.clear();
      buildBusyRef.current.clear();
      waveformDoneRef.current.clear();
      restoringSourcesRef.current.clear();
      enginePollRef.current = null;
      setIsPlaying(false);
      setProjectReady(false);
      projectReadyRef.current = false;
      setCurrentEpisode(null);
      try {
        await disposeEditor(
          resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
        );
      } catch {
        // No engine/source state exists yet on a fresh app start.
      }
      const workspaceId = audioEditorWorkspaceId(
        doc.episode === null
          ? "restored-project"
          : `episode-${String(doc.episode)}`,
      );
      try {
        await enterEditorWorkspace(
          workspaceId,
          resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
        );
      } catch (err: unknown) {
        void captureError({
          level: "warn",
          source: "audioEditorCache",
          message: `workspace-enter-failed (${workspaceId}): ${err instanceof Error ? err.message : "unknown"}`,
        });
      }
      sourcesRef.current = {};
      setSources({});
      setWaveformVersion((v) => v + 1);
      const controller = new AbortController();
      loadAbortRef.current = controller;
      waveformStartAtRef.current = performance.now();
      setAutosaveReady(false);
      autosaveReadyRef.current = false;
      activeProjectRef.current = false;

      setEdl(state.edl);
      edlRef.current = state.edl;
      setView(state.view);
      viewRef.current = state.view;
      playheadRef.current = state.playheadFrame;
      setPlayheadFrame(state.playheadFrame);
      selectionRef.current = state.selection;
      setSelection(state.selection);
      episodeNumberRef.current = doc.episode;
      const restoredStatus =
        doc.episode === null ? "unopened" : getEpisodeStatus(doc.episode);
      exportBaselineRef.current = {
        signature: editableContentSignature(state.edl),
        clean: restoredStatus === "opened" || restoredStatus === "exported",
      };
      undoStack.clear();
      clipboardRef.current = { items: [] };
      setSplitToolActive(false);
      setRenameTarget(null);
      setPitchSpeedTarget(null);
      setTrackRenameTarget(null);
      setResampleTrackTarget(null);

      const metaMap: Record<string, SourceMeta> = {};
      for (const source of doc.sources) {
        metaMap[source.id] = {
          fileId: source.id,
          name: source.name,
          sizeBytes: source.sizeBytes,
          md5: source.md5,
        };
      }
      for (const clip of state.edl.clips) {
        if (!clip.sourceId || metaMap[clip.sourceId]) continue;
        metaMap[clip.sourceId] = {
          fileId: clip.sourceId,
          name: clip.sourceName,
          sizeBytes: clip.sourceFormat?.sizeBytes ?? 0,
          md5: clip.sourceFormat?.md5 ?? "",
        };
      }
      const metas = Object.values(metaMap);
      const missingSources: SourceMeta[] = [];
      if (metas.length > 0) {
        const checks = await Promise.all(
          metas.map(async (meta) => {
            try {
              const prepared = await prepareSource(meta);
              const complete =
                prepared.complete ||
                (prepared.chunkCount > 0 &&
                  prepared.doneChunks.length >= prepared.chunkCount);
              return { meta, complete };
            } catch {
              return { meta, complete: false };
            }
          }),
        );
        for (const check of checks) {
          if (!check.complete) missingSources.push(check.meta);
        }
      }
      if (isSignalAborted(controller.signal)) return;
      sourceMetasRef.current = metaMap;
      const refs = sourceRefsForEdl(state.edl);
      const refsKey = JSON.stringify(refs);
      lastSourceRefsKeyRef.current = refsKey;
      setLoadingStatus("Restoring project...");
      if (refs.length > 0) await queueSourceRefsSync(refs, false);
      if (isSignalAborted(controller.signal)) return;

      if (missingSources.length > 0) {
        const expectedById = new Map<
          string,
          { md5: string; sizeBytes: number }
        >();
        for (const meta of metas) {
          const saved = doc.sources.find((item) => item.id === meta.fileId);
          expectedById.set(meta.fileId, {
            md5: saved?.md5 ?? meta.md5,
            sizeBytes: saved?.sizeBytes ?? meta.sizeBytes,
          });
        }
        const runReimport = async (): Promise<void> => {
          reimportBlockingRef.current = true;
          reimportRunRef.current = runReimport;
          for (const old of sessionsRef.current) old.cancel();
          sessionsRef.current = [];
          buildQueueRef.current.clear();
          buildBusyRef.current.clear();
          waveformDoneRef.current.clear();
          restoringSourcesRef.current.clear();
          const totals = new Map<string, number>();
          const dones = new Map<string, number>();
          const computePercent = (): number => {
            let total = 0;
            let done = 0;
            for (const value of totals.values()) total += value;
            for (const value of dones.values()) done += value;
            return total > 0
              ? Math.min(100, Math.round((done / total) * 100))
              : 0;
          };
          setReimportState({ status: "loading", percent: 0, error: null });
          setLoadingStatus(null);
          const sessions: SourceDownloadSession[] = [];
          try {
            for (const meta of metas) {
              if (
                !meta.fileId.trim() ||
                !meta.name.trim() ||
                !(meta.sizeBytes > 0)
              ) {
                throw new Error(
                  `Missing source metadata for ${meta.name.trim() || meta.fileId || "unknown source"}`,
                );
              }
            }
            const accessToken = await resolveAccessToken(false);
            if (!accessToken) {
              throw new Error(
                "Sign in to Google Drive to reimport workspace files",
              );
            }
            if (isSignalAborted(controller.signal)) return;
            for (const meta of metas) {
              const session = new SourceDownloadSession(
                meta,
                {
                  getToken: resolveAccessToken,
                  onProgress: (done, total) => {
                    dones.set(meta.fileId, done);
                    totals.set(meta.fileId, total);
                    const percent = computePercent();
                    setReimportState((prev) =>
                      prev && prev.status === "loading"
                        ? { ...prev, percent }
                        : prev,
                    );
                  },
                },
                AUDIO_DOWNLOAD_CHUNK_SIZE,
              );
              sessions.push(session);
            }
            sessionsRef.current = sessions;
            const prepared = await Promise.all(
              sessions.map((session) => session.ensurePrepared()),
            );
            prepared.forEach((entry, index) => {
              const meta = metas[index];
              if (!meta) return;
              totals.set(meta.fileId, entry.chunkCount);
              dones.set(meta.fileId, entry.doneChunks.length);
            });
            const initialPercent = computePercent();
            setReimportState((prev) =>
              prev && prev.status === "loading"
                ? { ...prev, percent: initialPercent }
                : prev,
            );
            const runs = sessions.map((session) => session.start());
            await Promise.all(runs);
            if (isSignalAborted(controller.signal)) {
              for (const session of sessions) session.cancel();
              return;
            }
            for (const session of sessions) {
              if (session.isCancelled()) {
                throw new Error(`${session.meta.name}: reimport cancelled`);
              }
              const failure = session.getFailure();
              if (failure) {
                throw new Error(`${session.meta.name}: ${failure.message}`);
              }
            }
            const nextSources: Record<string, OpenSourceInfo> = {};
            for (const meta of metas) {
              const expected = expectedById.get(meta.fileId) ?? {
                md5: meta.md5,
                sizeBytes: meta.sizeBytes,
              };
              const info = await openSource(meta.fileId);
              if (
                info.md5.toLowerCase() !== expected.md5.toLowerCase() ||
                info.sizeBytes !== expected.sizeBytes
              ) {
                throw new Error(`${meta.name} changed on Drive`);
              }
              nextSources[info.sourceId] = info;
            }
            sourcesRef.current = nextSources;
            setSources(nextSources);
            if (refs.length > 0) {
              lastSourceRefsKeyRef.current = "";
              await queueSourceRefsSync(refs, false);
            }
            lastSourceRefsKeyRef.current = refsKey;
            for (const session of sessions) {
              const chunks = session.getDoneChunks();
              const queue =
                buildQueueRef.current.get(session.meta.fileId) ?? [];
              for (const index of chunks) {
                if (!queue.includes(index)) queue.push(index);
              }
              buildQueueRef.current.set(session.meta.fileId, queue);
            }
            for (const sourceId of Object.keys(nextSources)) {
              schedulePeakBuild(sourceId);
            }
            // EDL/view edits loaded from the project document are kept as-is.
            try {
              await engineConfigure(buildEngineConfig(state.edl));
              if (!isSignalAborted(controller.signal)) {
                setProjectReady(true);
                projectReadyRef.current = true;
              }
            } catch (err) {
              void captureError({
                level: "warn",
                source: "audioEditorPlayback",
                message: `reimport-engine-configure-failed: ${err instanceof Error ? err.message : "unknown"}`,
              });
              showErrorToast("Audio output device unavailable");
            }
            if (isSignalAborted(controller.signal)) return;
            setLoadingStatus(null);
            setProjectError(null);
            activeProjectRef.current = true;
            autosaveReadyRef.current = true;
            setAutosaveReady(true);
            setCurrentEpisode(doc.episode);
            reimportBlockingRef.current = false;
            reimportRunRef.current = null;
            setReimportState(null);
            maybeShowRetentionNotice();
          } catch (err: unknown) {
            for (const session of sessions) session.cancel();
            sessionsRef.current = sessionsRef.current.filter(
              (existing) => !sessions.includes(existing),
            );
            const message = err instanceof Error ? err.message : String(err);
            void captureError({
              level: "warn",
              source: "audioEditorReimport",
              message: `reimport-failed: ${message}`,
            });
            reimportBlockingRef.current = true;
            reimportRunRef.current = runReimport;
            setLoadingStatus(null);
            setReimportState({
              status: "error",
              percent: computePercent(),
              error: message,
            });
          }
        };
        reimportRunRef.current = runReimport;
        await runReimport();
        return;
      }

      const results = await Promise.all(
        metas.map((meta) => {
          const saved = doc.sources.find((item) => item.id === meta.fileId);
          return restoreSource(meta, {
            verifyDrive: true,
            expected: {
              md5: saved?.md5 ?? meta.md5,
              sizeBytes: saved?.sizeBytes ?? meta.sizeBytes,
            },
          });
        }),
      );
      if (isSignalAborted(controller.signal)) return;
      if (outcome.recoveredFromBackup) {
        showInfoToast("Recovered project from backup");
      }
      const errors = results.flatMap((result) =>
        result.ok ? [] : [result.error ?? "source unavailable"],
      );
      if (errors.length > 0) {
        const message = errors.join("; ");
        setProjectError(message);
        showErrorToast(`Project restored; ${message}`);
      } else {
        setProjectError(null);
      }
      if (refs.length > 0) {
        lastSourceRefsKeyRef.current = refsKey;
        await queueSourceRefsSync(refs, false);
      }
      lastSourceRefsKeyRef.current = refsKey;
      try {
        await engineConfigure(buildEngineConfig(state.edl));
        if (!isSignalAborted(controller.signal)) {
          setProjectReady(true);
          projectReadyRef.current = true;
        }
      } catch (err) {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `restore-engine-configure-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
        showErrorToast("Audio output device unavailable");
      }
      if (isSignalAborted(controller.signal)) return;
      setLoadingStatus(null);
      activeProjectRef.current = true;
      autosaveReadyRef.current = true;
      setAutosaveReady(true);
      setCurrentEpisode(doc.episode);
    } catch (err) {
      setCurrentEpisode(null);
      const message = err instanceof Error ? err.message : String(err);
      void captureError({
        level: "warn",
        source: "audioEditorProject",
        message: `restore-project-failed: ${message}`,
      });
      setProjectError(`Could not restore project: ${message}`);
      showErrorToast(`Could not restore project: ${message}`);
      setLoadingStatus(null);
    } finally {
      restoringProjectRef.current = false;
    }
  }, [
    queueSourceRefsSync,
    restoreSource,
    undoStack,
    resolveAccessToken,
    maybeShowRetentionNotice,
    schedulePeakBuild,
  ]);

  useEffect(() => {
    if (restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    void restoreSavedProject();
  }, [restoreSavedProject]);

  const persistProject = useCallback(async (): Promise<void> => {
    if (reimportBlockingRef.current || !activeProjectRef.current) return;
    const doc = createProjectDocument({
      episode: episodeNumberRef.current,
      edl: edlRef.current,
      view: viewRef.current,
      playheadFrame: playheadRef.current,
      selection: selectionRef.current,
    });
    autosaveChainRef.current = autosaveChainRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          await saveProjectDocument(doc);
        } catch (err) {
          void captureError({
            level: "warn",
            source: "audioEditorProject",
            message: `autosave-failed: ${err instanceof Error ? err.message : "unknown"}`,
          });
        }
      });
    await autosaveChainRef.current;
  }, []);

  useEffect(() => {
    if (!autosaveReady) return;
    const timer = setTimeout(() => {
      void persistProject();
    }, AUTOSAVE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [edl, view, playheadFrame, selection, autosaveReady, persistProject]);

  const handleRenameTrack = useCallback((trackId: string) => {
    const track = edlRef.current.tracks.find((item) => item.id === trackId);
    if (!track) return;
    setTrackRenameTarget({ trackId, value: track.name });
  }, []);

  const handleDuplicateTrack = useCallback(
    (trackId: string) => {
      applyEdit("Duplicate track", (state) => duplicateTrack(state, trackId));
    },
    [applyEdit],
  );

  const handleDeleteTrack = useCallback(
    (trackId: string) => {
      applyEdit("Delete track", (state) => deleteTrack(state, trackId));
    },
    [applyEdit],
  );

  const handleTrackFormat = useCallback(
    (trackId: string, bitDepth: 16 | 24 | 32) => {
      applyEdit("Track format", (state) =>
        setTrackSampleFormat(state, trackId, bitDepth),
      );
    },
    [applyEdit],
  );

  const handleTrackRate = useCallback(
    (trackId: string, sampleRate: number) => {
      applyEdit("Track rate", (state) =>
        setTrackSampleRate(state, trackId, sampleRate),
      );
    },
    [applyEdit],
  );

  const handleResampleTrack = useCallback((trackId: string) => {
    const current = edlRef.current;
    const track = current.tracks.find((item) => item.id === trackId);
    if (!track) return;
    setResampleTrackTarget({
      trackId,
      trackName: track.name,
      currentRate: track.format?.sampleRate ?? current.sampleRate,
    });
  }, []);

  const handleApplySetup = useCallback(
    (trackId: string) => {
      const settings = normalizeDashboardSettings(dashboardSettingsRef.current);
      const channels =
        settings.channels === "mono"
          ? 1
          : settings.channels === "stereo"
            ? 2
            : settings.customChannelCount;
      const bitDepth =
        settings.format === "mp3" || settings.format === "m4a"
          ? null
          : settings.bitDepth;
      const setup = {
        format: settings.format,
        channels,
        sampleRate: settings.sampleRate,
        bitDepth,
      };
      applyEdit("Apply setup", (state) =>
        applyTrackSetup(state, trackId, setup),
      );
    },
    [applyEdit],
  );

  const applyPitchSpeed = (values: ClipPitchSpeedSettings) => {
    const target = pitchSpeedTarget;
    if (!target) return;
    setPitchSpeedTarget(null);
    applyEdit("Pitch and speed", (state) =>
      applyPitchAndSpeed(state, target.clipIds, values),
    );
  };

  const runExport = useCallback(async (): Promise<void> => {
    if (reimportBlockingRef.current) return;
    if (onExport) {
      onExport();
      return;
    }
    if (exportBusyRef.current) return;
    const currentEdl = edlRef.current;
    if (!currentEdl.clips.some((clip) => clip.sourceId)) {
      showErrorToast("Open an episode before exporting");
      return;
    }
    const settings = normalizeDashboardSettings(dashboardSettingsRef.current);
    const exportFolderId = settings.exportFolderId.trim();
    if (!exportFolderId) {
      showErrorToast("Choose an export folder in Dashboard before exporting");
      return;
    }
    const episode = episodeNumberRef.current;
    if (episode === null) {
      showErrorToast("Open an episode from Dashboard before exporting");
      return;
    }
    exportBusyRef.current = true;
    try {
      const sessions = sessionsRef.current;
      if (sessions.length > 0) {
        await Promise.all(sessions.map((session) => session.start()));
        const failure = sessions
          .map((session) => session.getFailure())
          .find((item) => item !== null);
        if (failure) {
          throw new Error(failure.message);
        }
      }
      const request = buildExportRenderRequest(currentEdl, settings);
      const artifact = await renderExport(request);
      const fileName = formatEpisodeFileName(settings, episode);
      const outcome = await exportArtifactToDrive({
        artifact,
        fileName,
        parentId: exportFolderId,
      });
      if (outcome.status === "uploaded") {
        dispatchEpisodeStatus(episode, "EXPORT_CONFIRMED");
        if (episodeNumberRef.current === episode) {
          const exportedSignature = editableContentSignature(currentEdl);
          exportBaselineRef.current = {
            signature: exportedSignature,
            clean: true,
          };
          if (editableContentSignature(edlRef.current) !== exportedSignature) {
            dispatchEpisodeStatus(episode, "EDIT");
          }
        }
        const clipped =
          artifact.clippedSamples > 0
            ? ` (${String(artifact.clippedSamples)} samples clipped)`
            : "";
        showSuccessToast(`Exported ${outcome.name}${clipped}`);
        void discardExport(artifact.path).catch((err: unknown) => {
          void captureError({
            level: "warn",
            source: "audioEditorExport",
            message: `discard-export-failed: ${err instanceof Error ? err.message : "unknown"}`,
          });
        });
      } else {
        showInfoToast("Export skipped: a file with this name already exists");
        void discardExport(artifact.path).catch(() => undefined);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      void captureError({
        level: "warn",
        source: "audioEditorExport",
        message: `export-failed: ${message}`,
      });
      showErrorToast(`Export failed: ${message}`);
    } finally {
      exportBusyRef.current = false;
    }
  }, [onExport]);

  // Engine state polling (5 Hz) while playing; RAF interpolates between samples.
  useEffect(() => {
    if (!projectReady || !isPlaying) return;
    let cancelled = false;
    const isCancelled = (): boolean => cancelled;
    let intervalId: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      if (isCancelled()) return;
      try {
        const state = await engineState();
        if (isCancelled() || !state) return;
        const current = enginePollRef.current;
        const endFrame =
          current?.endFrame ?? Number(projectDurationFrames(edlRef.current));
        enginePollRef.current = {
          basePosition: state.positionFrame,
          at: performance.now(),
          playing: state.playing,
          endFrame,
          sampleRate: edlRef.current.sampleRate,
        };
        playheadRef.current = BigInt(state.positionFrame);
        setPlayheadFrame(BigInt(state.positionFrame));
        if (state.playing && state.trackPeaks) {
          const nextLevels: Record<string, number> = {};
          for (const peak of state.trackPeaks) {
            nextLevels[peak.id] = linearPeakToDb(peak.peak);
          }
          setTrackLevelsDb(nextLevels);
        } else {
          setTrackLevelsDb(EMPTY_TRACK_LEVELS);
        }
        if (!state.playing && current?.playing) {
          setIsPlaying(false);
        }
      } catch (err) {
        setTrackLevelsDb(EMPTY_TRACK_LEVELS);
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `state-poll-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
      }
    };
    const timeoutId = setTimeout(() => {
      void poll();
      intervalId = setInterval(() => {
        void poll();
      }, ENGINE_POLL_INTERVAL_MS);
    }, ENGINE_FIRST_POLL_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      if (intervalId !== undefined) clearInterval(intervalId);
    };
  }, [projectReady, isPlaying]);

  // Push volume/mute/solo/channel changes to the engine at block boundaries.
  const tracksSignature = JSON.stringify(
    edl.tracks.map((t) => [
      t.id,
      t.volumeDb,
      t.muted,
      t.solo,
      t.format?.channels ?? 0,
    ]),
  );
  useEffect(() => {
    if (!projectReady) return;
    void engineUpdateTracks(buildEngineConfig(edlRef.current).tracks).catch(
      (err: unknown) => {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `update-tracks-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
      },
    );
  }, [tracksSignature, projectReady]);

  // Reconfigure the engine when clip edits change the EDL geometry/pitch.
  const clipsSignature = JSON.stringify({
    tracks: edl.tracks.map((track) => track.id),
    clips: edl.clips.map((clip) => [
      clip.id,
      clip.trackId,
      clip.sourceId ?? "",
      String(clip.startFrame),
      String(clip.durationFrames),
      String(clip.offsetFrames),
      clip.stretch ?? 1,
      clip.pitchSemitones ?? 0,
      clip.formantCompensation ?? false,
    ]),
  });
  useEffect(() => {
    if (!projectReady) return;
    void engineConfigure(buildEngineConfig(edlRef.current)).catch(
      (err: unknown) => {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `reconfigure-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
      },
    );
  }, [clipsSignature, projectReady]);

  // Keep backend source cache refcounts synced with the EDL clip references.
  useEffect(() => {
    if (restoringProjectRef.current) return;
    const refs = sourceRefsForEdl(edl);
    const key = JSON.stringify(refs);
    if (key === lastSourceRefsKeyRef.current) return;
    if (refs.length === 0 && lastSourceRefsKeyRef.current === "") return;
    lastSourceRefsKeyRef.current = key;
    void queueSourceRefsSync(refs, true);
  }, [edl, queueSourceRefsSync, sources]);

  // Stop audio and release engine/PCM/threads when leaving the editor.
  useEffect(() => {
    return () => {
      if (autosaveReadyRef.current && activeProjectRef.current) {
        void persistProject();
      }
      loadAbortRef.current?.abort();
      for (const session of sessionsRef.current) session.cancel();
      void disposeEditor(
        resolveWorkspaceRetentionSeconds(editorSettingsRef.current),
      ).catch(() => undefined);
    };
  }, [persistProject]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (reimportBlockingRef.current) {
        if (event.key === "Escape" || matchEditorShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      const modalOpen =
        renameTarget !== null ||
        pitchSpeedTarget !== null ||
        trackRenameTarget !== null ||
        resampleTrackTarget !== null;
      if (event.key === "Escape") {
        if (
          isEditableTarget(event.target) ||
          isDashboardOpen ||
          isSettingsOpen ||
          modalOpen ||
          document.querySelector('[role="menu"], [role="dialog"]') !== null
        ) {
          return;
        }
        if (selectionRef.current === null) return;
        event.preventDefault();
        event.stopPropagation();
        clearTimeSelection();
        return;
      }
      const shortcut = matchEditorShortcut(event);
      if (!shortcut) return;
      const isGlobalEditorShortcut =
        shortcut === "toggle-dashboard" || shortcut === "export";
      if (isEditableTarget(event.target) && !isGlobalEditorShortcut) return;
      if (isDashboardOpen && !isGlobalEditorShortcut) return;
      if (modalOpen && !isGlobalEditorShortcut) return;

      event.preventDefault();
      event.stopPropagation();

      switch (shortcut) {
        case "toggle-dashboard":
          setIsDashboardOpen((open) => !open);
          break;
        case "export":
          void runExport();
          break;
        case "toggle-playback":
          togglePlayback();
          break;
        case "zoom-in":
        case "zoom-out": {
          const factor =
            shortcut === "zoom-in" ? ZOOM_IN_FACTOR : ZOOM_OUT_FACTOR;
          setView((prev) => {
            const playheadPx = frameToPixelInView(playheadRef.current, prev);
            const anchorPx = Math.max(
              0,
              Math.min(viewportWidthRef.current, playheadPx),
            );
            return zoomFramesPerPixelByFactor(
              prev,
              edlRef.current.sampleRate,
              factor,
              anchorPx,
            );
          });
          break;
        }
        case "undo": {
          if (isPlayingRef.current) void pauseRealPlayback();
          const next = undoStack.undo(edlRef.current);
          edlRef.current = next;
          setEdl(next);
          syncEpisodeStatusForEdl(next);
          break;
        }
        case "redo": {
          if (isPlayingRef.current) void pauseRealPlayback();
          const next = undoStack.redo(edlRef.current);
          edlRef.current = next;
          setEdl(next);
          syncEpisodeStatusForEdl(next);
          break;
        }
        case "split-clip": {
          const sel = selectionRef.current;
          const frames: Frame[] = [];
          if (sel && sel.endFrame > sel.startFrame) {
            frames.push(sel.startFrame, sel.endFrame);
          } else {
            frames.push(getPlayheadFrame());
          }
          const current = edlRef.current;
          if (splitAtFrames(current, frames) !== current) {
            applyEdit("Split clip", (state) => splitAtFrames(state, frames));
          }
          break;
        }
        case "split-tool":
          setSplitToolActive((active) => !active);
          break;
        case "join-clips": {
          const current = edlRef.current;
          const ids = [...current.selectedClipIds];
          const check = joinCheck(current, ids);
          if (!check.ok) {
            showErrorToast(`Cannot join clips: ${check.reason}`);
            break;
          }
          applyEdit("Join clips", (state) => joinClips(state, ids));
          break;
        }
        case "pitch-up":
        case "pitch-down": {
          const ids = [...edlRef.current.selectedClipIds];
          if (ids.length === 0) break;
          const delta = shortcut === "pitch-up" ? 1 : -1;
          applyEdit(delta > 0 ? "Pitch up" : "Pitch down", (state) =>
            changePitch(state, ids, delta),
          );
          break;
        }
        case "pitch-speed": {
          const current = edlRef.current;
          const ids = current.selectedClipIds.filter((id) =>
            current.clips.some((clip) => clip.id === id),
          );
          const clip = current.clips.find((item) => item.id === ids[0]);
          if (ids.length === 0 || !clip) {
            showErrorToast("Select a clip first");
            break;
          }
          const pitch = clipPitch(clip);
          const semitones = Math.trunc(pitch);
          const cents = Math.round((pitch - semitones) * 100);
          setPitchSpeedTarget({
            clipIds: ids,
            clipLabel:
              ids.length > 1 ? `${String(ids.length)} clips` : clip.name,
            initial: {
              semitones,
              cents,
              speedPercent: clipSpeedPercent(clip),
              formantCompensation: clip.formantCompensation === true,
            },
          });
          break;
        }
        case "copy": {
          const current = edlRef.current;
          const board = copySelection(
            current,
            selectionRef.current,
            current.selectedClipIds,
          );
          if (board.items.length > 0) clipboardRef.current = board;
          break;
        }
        case "cut": {
          const current = edlRef.current;
          const result = cutSelection(
            current,
            selectionRef.current,
            current.selectedClipIds,
          );
          if (result.clipboard.items.length === 0) break;
          clipboardRef.current = result.clipboard;
          const nextEdl = result.edl;
          applyEdit("Cut", () => nextEdl);
          clearTimeSelection();
          break;
        }
        case "paste": {
          const board = clipboardRef.current;
          if (board.items.length === 0) break;
          const startFrame = getPlayheadFrame();
          const targetTrackId = edlRef.current.selectedTrackId;
          applyEdit("Paste", (state) =>
            pasteClipboard(state, board, startFrame, targetTrackId),
          );
          break;
        }
        case "delete-selection": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!(sel && sel.endFrame > sel.startFrame) && ids.length === 0) {
            break;
          }
          applyEdit("Delete", (state) => deleteSelection(state, sel, ids));
          clearTimeSelection();
          break;
        }
        case "ripple-delete": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!(sel && sel.endFrame > sel.startFrame) && ids.length === 0) {
            break;
          }
          applyEdit("Ripple delete", (state) =>
            rippleDeleteSelection(state, sel, ids),
          );
          clearTimeSelection();
          break;
        }
        case "duplicate": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!(sel && sel.endFrame > sel.startFrame) && ids.length === 0) {
            break;
          }
          applyEdit("Duplicate", (state) =>
            duplicateSelection(state, sel, ids),
          );
          break;
        }
        case "silence-selection": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!(sel && sel.endFrame > sel.startFrame) && ids.length === 0) {
            break;
          }
          applyEdit("Silence selection", (state) =>
            silenceSelection(state, sel, ids),
          );
          clearTimeSelection();
          break;
        }
        case "trim": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!(sel && sel.endFrame > sel.startFrame) && ids.length === 0) {
            break;
          }
          applyEdit("Trim to selection", (state) =>
            trimToSelection(state, sel, ids),
          );
          break;
        }
        case "select-all": {
          const { edl: next } = selectAllClips(edlRef.current);
          edlRef.current = next;
          setEdl(next);
          selectionRef.current = null;
          setSelection(null);
          break;
        }
        case "rename-clip": {
          const current = edlRef.current;
          const selectedId = current.selectedClipIds[0];
          const clip = selectedId
            ? current.clips.find((c) => c.id === selectedId)
            : undefined;
          if (clip) setRenameTarget({ clipId: clip.id, value: clip.name });
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [
    isDashboardOpen,
    isSettingsOpen,
    renameTarget,
    pitchSpeedTarget,
    trackRenameTarget,
    resampleTrackTarget,
    runExport,
    undoStack,
    syncEpisodeStatusForEdl,
    togglePlayback,
    pauseRealPlayback,
    startRealPlayback,
    applyEdit,
    getPlayheadFrame,
    clearTimeSelection,
  ]);

  const handleViewportWidthChange = useCallback((width: number) => {
    viewportWidthRef.current = width;
  }, []);

  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameClipId = renameTarget?.clipId ?? null;
  useEffect(() => {
    if (renameClipId !== null) renameInputRef.current?.focus();
  }, [renameClipId]);

  const commitRename = () => {
    if (!renameTarget) return;
    const { clipId, value } = renameTarget;
    setRenameTarget(null);
    const trimmed = value.trim();
    if (!trimmed) return;
    applyEdit("Rename clip", (state) => renameClip(state, clipId, trimmed));
  };

  const trackRenameInputRef = useRef<HTMLInputElement | null>(null);
  const trackRenameId = trackRenameTarget?.trackId ?? null;
  useEffect(() => {
    if (trackRenameId !== null) trackRenameInputRef.current?.focus();
  }, [trackRenameId]);

  const commitTrackRename = () => {
    if (!trackRenameTarget) return;
    const { trackId, value } = trackRenameTarget;
    setTrackRenameTarget(null);
    const trimmed = value.trim();
    if (!trimmed) return;
    applyEdit("Rename track", (state) => renameTrack(state, trackId, trimmed));
  };

  const resampleTarget = resampleTrackTarget;
  const commitResampleTrack = (sampleRate: number) => {
    if (!resampleTarget) return;
    const trackId = resampleTarget.trackId;
    setResampleTrackTarget(null);
    applyEdit("Resample track", (state) =>
      setTrackSampleRate(state, trackId, sampleRate),
    );
  };

  const toolbarButtonClass =
    "flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors";

  return (
    <main
      data-testid="editor-root"
      data-load-audio-ms={loadMetrics.audioReadyMs}
      data-load-waveform-ms={loadMetrics.waveformReadyMs}
      className="flex-1 min-h-0 flex flex-col overflow-hidden"
      style={{ background: colors.appBackground, color: colors.textPrimary }}
    >
      <div
        data-testid="editor-toolbar"
        className="shrink-0 h-12 px-4 flex items-center justify-between gap-2 border-b"
        style={{ borderColor: colors.border }}
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={isDashboardOpen}
            title="Ctrl+Shift+F"
            onClick={() => {
              if (reimportBlockingRef.current) return;
              setIsDashboardOpen((open) => !open);
            }}
            className={toolbarButtonClass}
            style={{
              background: isDashboardOpen
                ? "rgba(66, 133, 244, 0.16)"
                : "transparent",
              color: isDashboardOpen ? colors.focusBorder : colors.textPrimary,
              border: `1px solid ${colors.border}`,
            }}
          >
            <LayoutDashboard className="w-4 h-4" aria-hidden="true" />
            Dashboard
          </button>
          <button
            type="button"
            title="Ctrl+Shift+E"
            onClick={() => {
              void runExport();
            }}
            className={`${toolbarButtonClass} bg-brand-primary hover:bg-brand-hover text-white`}
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            Export
          </button>
        </div>
        <button
          type="button"
          onClick={() => {
            if (reimportBlockingRef.current) return;
            setIsSettingsOpen(true);
          }}
          className={toolbarButtonClass}
          style={{
            color: colors.textPrimary,
            border: `1px solid ${colors.border}`,
          }}
        >
          <Settings className="w-4 h-4" aria-hidden="true" />
          Editor settings
        </button>
      </div>

      {isDashboardOpen ? (
        <AudioEditorDashboard
          settings={dashboardSettings}
          onChange={updateDashboardSettings}
          token={token}
          selectedEpisode={currentEpisode}
          onOpenEpisode={(entry, files) => {
            void handleOpenEpisode(entry, files);
          }}
        />
      ) : (
        <AudioEditorWorkspace
          edl={edl}
          isPlaying={isPlaying}
          trackLevelsDb={trackLevelsDb}
          fitTrackHeight={editorSettings.fitTrackHeight}
          view={view}
          playheadFrame={playheadFrame}
          getPlayheadFrame={getPlayheadFrame}
          selection={selection}
          sources={sourceRuntime}
          waveformVersion={waveformVersion}
          loadingStatus={loadingStatus}
          projectError={projectError}
          splitToolActive={splitToolActive}
          onViewChange={setView}
          onSelectionChange={handleSelectionChange}
          onSeek={handleSeek}
          onSelectTrack={(trackId) => {
            if (reimportBlockingRef.current) return;
            const current = edlRef.current;
            if (current.selectedTrackId === trackId) return;
            const next = { ...current, selectedTrackId: trackId };
            edlRef.current = next;
            setEdl(next);
          }}
          onSelectClips={handleSelectClips}
          onApplyEdit={applyEdit}
          onVolumeChange={(trackId, volumeDb) => {
            runCommand(setTrackVolumeCommand(trackId, volumeDb), false);
          }}
          onToggleMute={(trackId, muted) => {
            runCommand(setTrackMutedCommand(trackId, muted));
          }}
          onToggleSolo={(trackId, solo) => {
            runCommand(setTrackSoloCommand(trackId, solo));
          }}
          onRenameTrack={handleRenameTrack}
          onDuplicateTrack={handleDuplicateTrack}
          onDeleteTrack={handleDeleteTrack}
          onTrackFormat={handleTrackFormat}
          onTrackRate={handleTrackRate}
          onResampleTrack={handleResampleTrack}
          onApplySetup={handleApplySetup}
          onViewportWidthChange={handleViewportWidthChange}
        />
      )}

      {isSettingsOpen ? (
        <EditorSettingsDialog
          settings={editorSettings}
          onChange={updateEditorSettings}
          onClose={() => {
            setIsSettingsOpen(false);
          }}
        />
      ) : null}

      {reimportState ? (
        <WorkspaceReimportDialog
          status={reimportState.status}
          percent={reimportState.percent}
          error={reimportState.error}
          onRetry={() => {
            void reimportRunRef.current?.();
          }}
        />
      ) : null}

      {retentionNoticeOpen ? (
        <RetentionNoticeDialog onClose={closeRetentionNotice} />
      ) : null}

      {pitchSpeedTarget ? (
        <PitchSpeedDialog
          clipLabel={pitchSpeedTarget.clipLabel}
          initial={pitchSpeedTarget.initial}
          onApply={applyPitchSpeed}
          onClose={() => {
            setPitchSpeedTarget(null);
          }}
        />
      ) : null}

      {resampleTarget ? (
        <ResampleTrackDialog
          trackName={resampleTarget.trackName}
          currentRate={resampleTarget.currentRate}
          onResample={commitResampleTrack}
          onClose={() => {
            setResampleTrackTarget(null);
          }}
        />
      ) : null}

      {trackRenameTarget ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Rename track"
            className="w-72 rounded-xl border p-4 shadow-2xl"
            style={{
              background: colors.panelBackground,
              borderColor: colors.border,
            }}
          >
            <label
              htmlFor="editor-rename-track-input"
              className="block text-xs mb-1"
              style={{ color: colors.textSecondary }}
            >
              Track name
            </label>
            <input
              id="editor-rename-track-input"
              ref={trackRenameInputRef}
              aria-label="Rename track"
              spellCheck={false}
              value={trackRenameTarget.value}
              onChange={(event) => {
                setTrackRenameTarget({
                  trackId: trackRenameTarget.trackId,
                  value: event.target.value,
                });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  commitTrackRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setTrackRenameTarget(null);
                }
              }}
              className="w-full rounded-lg px-3 py-2 text-sm outline-none"
              style={{
                background: colors.appBackground,
                color: colors.textPrimary,
                border: `1px solid ${colors.border}`,
              }}
            />
            <p
              className="mt-2 text-[11px]"
              style={{ color: colors.textSecondary }}
            >
              Enter to save · Esc to cancel
            </p>
          </div>
        </div>
      ) : null}

      <UploadConflictDialog />

      {renameTarget ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Rename clip"
            className="w-72 rounded-xl border p-4 shadow-2xl"
            style={{
              background: colors.panelBackground,
              borderColor: colors.border,
            }}
          >
            <label
              htmlFor="editor-rename-clip-input"
              className="block text-xs mb-1"
              style={{ color: colors.textSecondary }}
            >
              Clip name
            </label>
            <input
              id="editor-rename-clip-input"
              ref={renameInputRef}
              aria-label="Rename clip"
              spellCheck={false}
              value={renameTarget.value}
              onChange={(event) => {
                setRenameTarget({
                  clipId: renameTarget.clipId,
                  value: event.target.value,
                });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  commitRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setRenameTarget(null);
                }
              }}
              className="w-full rounded-lg px-3 py-2 text-sm outline-none"
              style={{
                background: colors.appBackground,
                color: colors.textPrimary,
                border: `1px solid ${colors.border}`,
              }}
            />
            <p
              className="mt-2 text-[11px]"
              style={{ color: colors.textSecondary }}
            >
              Enter to save · Esc to cancel
            </p>
          </div>
        </div>
      ) : null}
    </main>
  );
}

function toSourceRuntime(
  sources: Record<string, OpenSourceInfo>,
): Record<string, SourceRuntimeInfo> {
  const runtime: Record<string, SourceRuntimeInfo> = {};
  for (const [id, info] of Object.entries(sources)) {
    runtime[id] = {
      sampleRate: info.sampleRate,
      durationFrames: info.durationFrames,
      channels: info.channels,
    };
  }
  return runtime;
}
