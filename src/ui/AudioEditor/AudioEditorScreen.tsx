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
  changePitch,
  copySelection,
  cutSelection,
  deleteSelection,
  duplicateSelection,
  editCommand,
  isStretchOutOfQualityRange,
  joinCheck,
  joinClips,
  pasteClipboard,
  renameClip,
  rippleDeleteSelection,
  selectAllClips,
  setClipSelection,
  silenceSelection,
  splitAtFrames,
  trimToSelection,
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
import { matchEditorShortcut } from "../../audioEditor/shortcuts";
import {
  formatEpisodeFileName,
  loadDashboardSettings,
  loadEditorSettings,
  normalizeDashboardSettings,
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
  openSource,
  renderExport,
  syncSourceRefs,
  type OpenSourceInfo,
  type SourceRefCount,
} from "../../audioEditor/native";
import { buildEngineConfig, buildEpisodeEdl } from "../../audioEditor/project";
import {
  buildExportRenderRequest,
  proposeDashboardSettingsFromFormat,
} from "../../audioEditor/exportOptions";
import { exportArtifactToDrive } from "../../audioEditor/exportFlow";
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
import type { SourceRuntimeInfo } from "./waveformDrawing";
import type { WaveformSelection } from "./WaveformLanes";

const INITIAL_PIXELS_PER_SECOND = 80;
const ZOOM_IN_FACTOR = 1.25;
const ZOOM_OUT_FACTOR = 0.8;
const ENGINE_POLL_INTERVAL_MS = 200;
const ENGINE_FIRST_POLL_DELAY_MS = 120;
const PEAK_BUILD_BATCH = 4;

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

export function AudioEditorScreen({ onExport, token }: AudioEditorScreenProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const [edl, setEdl] = useState<Edl>(createSampleEdl);
  const [undoStack] = useState(() => new UndoStack());
  const [isDashboardOpen, setIsDashboardOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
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

  const sourceRuntime = useMemo(() => toSourceRuntime(sources), [sources]);

  const updateEditorSettings = (next: EditorSettings) => {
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

  const runCommand = useCallback(
    (command: EdlCommand) => {
      try {
        const next = undoStack.execute(edlRef.current, command);
        edlRef.current = next;
        setEdl(next);
      } catch (err) {
        void captureError({
          level: "warn",
          source: "audioEditorEdit",
          message: `command-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
        showErrorToast("Edit failed: invalid edit state");
      }
    },
    [undoStack],
  );

  const applyEdit = useCallback(
    (label: string, transform: EditTransform) => {
      if (isPlayingRef.current) {
        void pauseRealPlayback();
      }
      try {
        const command = editCommand(`edit:${label}`, label, transform);
        const next = undoStack.execute(edlRef.current, command);
        edlRef.current = next;
        setEdl(next);
        if (
          label === "Stretch clip" &&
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
    [pauseRealPlayback, undoStack],
  );

  const handleSelectClips = useCallback(
    (clipIds: string[], trackId?: string) => {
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
      selectionRef.current = next;
      setSelection(next);
    },
    [],
  );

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
    async (meta: SourceMeta): Promise<void> => {
      const sourceId = meta.fileId;
      if (restoringSourcesRef.current.has(sourceId)) return;
      restoringSourcesRef.current.add(sourceId);
      try {
        const resolveToken = async (force: boolean): Promise<string | null> => {
          try {
            const fresh = await getValidToken(force);
            if (fresh) return fresh;
          } catch {
            // fall through to prop token
          }
          if (!force && token) return token;
          return null;
        };
        sessionsRef.current = sessionsRef.current.filter(
          (session) => session.meta.fileId !== sourceId,
        );
        const session = new SourceDownloadSession(
          meta,
          {
            getToken: resolveToken,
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
        if (session.isCancelled()) return;
        const info = await openSource(sourceId);
        sourcesRef.current = { ...sourcesRef.current, [sourceId]: info };
        lastSourceRefsKeyRef.current = "";
        setSources(sourcesRef.current);
        await run.catch(() => undefined);
      } catch (err: unknown) {
        void captureError({
          level: "warn",
          source: "audioEditorCache",
          message: `restore-source-failed (${sourceId}): ${err instanceof Error ? err.message : "unknown"}`,
        });
      } finally {
        restoringSourcesRef.current.delete(sourceId);
      }
    },
    [schedulePeakBuild, token],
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
    // Switch project: stop old audio stream and release PCM/source pins.
    try {
      await disposeEditor();
    } catch {
      // First load has no engine/source state yet.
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
    setLoadingStatus(`Loading episode ${String(entry.episode)}…`);

    const resolveToken = async (force: boolean) => {
      try {
        const fresh = await getValidToken(force);
        if (fresh) return fresh;
      } catch {
        // fall through to prop token for non-refresh calls
      }
      if (!force && token) return token;
      return null;
    };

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

  const runExport = useCallback(async (): Promise<void> => {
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
        if (!state.playing && current?.playing) {
          setIsPlaying(false);
        }
      } catch (err) {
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

  // Push volume/mute/solo changes to the engine at block boundaries.
  const tracksSignature = JSON.stringify(
    edl.tracks.map((t) => [t.id, t.volumeDb, t.muted, t.solo]),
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
    const counts = new Map<string, number>();
    for (const clip of edl.clips) {
      if (!clip.sourceId) continue;
      counts.set(clip.sourceId, (counts.get(clip.sourceId) ?? 0) + 1);
    }
    const refs = [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([sourceId, count]) => ({ sourceId, count }));
    const key = JSON.stringify(refs);
    if (key === lastSourceRefsKeyRef.current) return;
    if (refs.length === 0 && lastSourceRefsKeyRef.current === "") return;
    lastSourceRefsKeyRef.current = key;
    void queueSourceRefsSync(refs, true);
  }, [edl, queueSourceRefsSync, sources]);

  // Stop audio and release engine/PCM/threads when leaving the editor.
  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
      for (const session of sessionsRef.current) session.cancel();
      void disposeEditor().catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const shortcut = matchEditorShortcut(event);
      if (!shortcut) return;
      const isGlobalEditorShortcut =
        shortcut === "toggle-dashboard" || shortcut === "export";
      if (isEditableTarget(event.target) && !isGlobalEditorShortcut) return;
      if (isDashboardOpen && !isGlobalEditorShortcut) return;
      if (renameTarget !== null && !isGlobalEditorShortcut) return;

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
          break;
        }
        case "redo": {
          if (isPlayingRef.current) void pauseRealPlayback();
          const next = undoStack.redo(edlRef.current);
          edlRef.current = next;
          setEdl(next);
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
          // Pitch and Speed dialog (pitch-speed) lands in phase 6.
          break;
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [
    isDashboardOpen,
    renameTarget,
    runExport,
    undoStack,
    togglePlayback,
    pauseRealPlayback,
    startRealPlayback,
    applyEdit,
    getPlayheadFrame,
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

  const toolbarButtonClass =
    "flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors";

  return (
    <main
      data-testid="editor-root"
      data-load-audio-ms={loadMetrics.audioReadyMs}
      data-load-waveform-ms={loadMetrics.waveformReadyMs}
      className="flex-1 min-h-0 flex flex-col"
      style={{ background: colors.appBackground, color: colors.textPrimary }}
    >
      <div
        className="shrink-0 h-12 px-4 flex items-center justify-end gap-2 border-b"
        style={{ borderColor: colors.border }}
      >
        <button
          type="button"
          aria-pressed={isDashboardOpen}
          title="Ctrl+Shift+F"
          onClick={() => {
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
        <button
          type="button"
          onClick={() => {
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
          onOpenEpisode={(entry, files) => {
            void handleOpenEpisode(entry, files);
          }}
        />
      ) : (
        <AudioEditorWorkspace
          edl={edl}
          isPlaying={isPlaying}
          fitTrackHeight={editorSettings.fitTrackHeight}
          view={view}
          playheadFrame={playheadFrame}
          getPlayheadFrame={getPlayheadFrame}
          selection={selection}
          sources={sourceRuntime}
          waveformVersion={waveformVersion}
          loadingStatus={loadingStatus}
          splitToolActive={splitToolActive}
          onViewChange={setView}
          onSelectionChange={handleSelectionChange}
          onSeek={handleSeek}
          onSelectTrack={(trackId) => {
            const current = edlRef.current;
            if (current.selectedTrackId === trackId) return;
            const next = { ...current, selectedTrackId: trackId };
            edlRef.current = next;
            setEdl(next);
          }}
          onSelectClips={handleSelectClips}
          onApplyEdit={applyEdit}
          onVolumeChange={(trackId, volumeDb) => {
            runCommand(setTrackVolumeCommand(trackId, volumeDb));
          }}
          onToggleMute={(trackId, muted) => {
            runCommand(setTrackMutedCommand(trackId, muted));
          }}
          onToggleSolo={(trackId, solo) => {
            runCommand(setTrackSoloCommand(trackId, solo));
          }}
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
