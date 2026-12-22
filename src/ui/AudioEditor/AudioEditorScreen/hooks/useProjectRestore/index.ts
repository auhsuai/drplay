import {
  useCallback,
  useEffect,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  AUDIO_DOWNLOAD_CHUNK_SIZE,
  SourceDownloadSession,
} from "../../../../../audioEditor/driveDownload";
import type { Edl, UndoStack } from "../../../../../audioEditor/edl";
import type { EdlClipboard } from "../../../../../audioEditor/editing";
import { getEpisodeStatus } from "../../../../../audioEditor/episodeStatus";
import {
  disposeEditor,
  engineConfigure,
  enterEditorWorkspace,
  openSource,
  prepareSource,
  type OpenSourceInfo,
  type SourceMeta,
} from "../../../../../audioEditor/native";
import { buildEngineConfig } from "../../../../../audioEditor/project";
import {
  createProjectDocument,
  loadProjectDocument,
  projectDocumentToState,
  ProjectStoreError,
  saveProjectDocument,
} from "../../../../../audioEditor/projectStore";
import {
  audioEditorWorkspaceId,
  resolveWorkspaceRetentionSeconds,
  type EditorSettings,
} from "../../../../../audioEditor/settings";
import type {
  Frame,
  FrameTimelineView,
} from "../../../../../audioEditor/timeline";
import { captureError } from "../../../../../utils/errorLog";
import {
  showErrorToast,
  showInfoToast,
} from "../../../../../utils/simpleToast";
import type { WaveformSelection } from "../../../WaveformLanes";
import {
  editableContentSignature,
  errorMessage,
  errorText,
  type PitchSpeedTarget,
} from "../../editorModel";
import {
  buildRestoredSourceMetaMap,
  computeReimportPercent,
  expectedSourceChecksum,
  isRestoredBaselineClean,
  missingSourceMetadataMessage,
  restoredEpisodeStatus,
  restoredWorkspaceName,
  withReimportPercent,
  type ReimportState,
} from "../../projectModel";
import { isSignalAborted, sourceRefsForEdl } from "../../sourceModel";
import type {
  EnginePollState,
  ExportBaseline,
  RenameTarget,
  ResampleTrackTarget,
  TrackRenameTarget,
} from "../types";
import type { RestoreSourceOptions, RestoreSourceOutcome } from "../useSources";
const AUTOSAVE_DEBOUNCE_MS = 400;
export interface UseProjectRestoreInput {
  restoringProjectRef: { current: boolean };
  restoreStartedRef: { current: boolean };
  loadAbortRef: { current: AbortController | null };
  sessionsRef: { current: SourceDownloadSession[] };
  buildQueueRef: { current: Map<string, number[]> };
  buildBusyRef: { current: Set<string> };
  waveformDoneRef: { current: Set<string> };
  restoringSourcesRef: { current: Set<string> };
  enginePollRef: { current: EnginePollState | null };
  projectReadyRef: { current: boolean };
  editorSettingsRef: { current: EditorSettings };
  sourcesRef: { current: Record<string, OpenSourceInfo> };
  waveformStartAtRef: { current: number };
  autosaveReadyRef: { current: boolean };
  activeProjectRef: { current: boolean };
  edlRef: { current: Edl };
  viewRef: { current: FrameTimelineView };
  playheadRef: { current: Frame };
  selectionRef: { current: WaveformSelection | null };
  episodeNumberRef: { current: number | null };
  autosaveChainRef: { current: Promise<void> };
  exportBaselineRef: { current: ExportBaseline | null };
  reimportBlockingRef: { current: boolean };
  reimportRunRef: { current: (() => Promise<void>) | null };
  sourceMetasRef: { current: Record<string, SourceMeta> };
  lastSourceRefsKeyRef: { current: string };
  setIsPlaying: Dispatch<SetStateAction<boolean>>;
  setProjectReady: Dispatch<SetStateAction<boolean>>;
  setCurrentEpisode: Dispatch<SetStateAction<number | null>>;
  setSources: Dispatch<SetStateAction<Record<string, OpenSourceInfo>>>;
  setWaveformVersion: Dispatch<SetStateAction<number>>;
  setAutosaveReady: Dispatch<SetStateAction<boolean>>;
  setEdl: Dispatch<SetStateAction<Edl>>;
  setView: Dispatch<SetStateAction<FrameTimelineView>>;
  setSelection: Dispatch<SetStateAction<WaveformSelection | null>>;
  setPlayheadFrame: Dispatch<SetStateAction<Frame>>;
  setSplitToolActive: Dispatch<SetStateAction<boolean>>;
  setRenameTarget: Dispatch<SetStateAction<RenameTarget | null>>;
  setPitchSpeedTarget: Dispatch<SetStateAction<PitchSpeedTarget | null>>;
  setTrackRenameTarget: Dispatch<SetStateAction<TrackRenameTarget | null>>;
  setResampleTrackTarget: Dispatch<SetStateAction<ResampleTrackTarget | null>>;
  setLoadingStatus: Dispatch<SetStateAction<string | null>>;
  setReimportState: Dispatch<SetStateAction<ReimportState | null>>;
  setProjectError: Dispatch<SetStateAction<string | null>>;
  autosaveReady: boolean;
  edl: Edl;
  view: FrameTimelineView;
  playheadFrame: Frame;
  selection: WaveformSelection | null;
  undoStack: UndoStack;
  clipboardRef: { current: EdlClipboard };
  resolveAccessToken: (force: boolean) => Promise<string | null>;
  queueSourceRefsSync: (
    refs: readonly { sourceId: string; count: number }[],
    handleMissing: boolean,
  ) => Promise<void>;
  restoreSource: (
    meta: SourceMeta,
    options?: RestoreSourceOptions,
  ) => Promise<RestoreSourceOutcome>;
  schedulePeakBuild: (sourceId: string) => void;
  maybeShowRetentionNotice: () => void;
}
export function useProjectRestore({
  restoringProjectRef,
  restoreStartedRef,
  loadAbortRef,
  sessionsRef,
  buildQueueRef,
  buildBusyRef,
  waveformDoneRef,
  restoringSourcesRef,
  enginePollRef,
  projectReadyRef,
  editorSettingsRef,
  sourcesRef,
  waveformStartAtRef,
  autosaveReadyRef,
  activeProjectRef,
  edlRef,
  viewRef,
  playheadRef,
  selectionRef,
  episodeNumberRef,
  autosaveChainRef,
  exportBaselineRef,
  reimportBlockingRef,
  reimportRunRef,
  sourceMetasRef,
  lastSourceRefsKeyRef,
  setIsPlaying,
  setProjectReady,
  setCurrentEpisode,
  setSources,
  setWaveformVersion,
  setAutosaveReady,
  setEdl,
  setView,
  setSelection,
  setPlayheadFrame,
  setSplitToolActive,
  setRenameTarget,
  setPitchSpeedTarget,
  setTrackRenameTarget,
  setResampleTrackTarget,
  setLoadingStatus,
  setReimportState,
  setProjectError,
  autosaveReady,
  edl,
  view,
  playheadFrame,
  selection,
  undoStack,
  clipboardRef,
  resolveAccessToken,
  queueSourceRefsSync,
  restoreSource,
  schedulePeakBuild,
  maybeShowRetentionNotice,
}: UseProjectRestoreInput) {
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
        restoredWorkspaceName(doc.episode),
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
          message: `workspace-enter-failed (${workspaceId}): ${errorMessage(err)}`,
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
      const restoredStatus = restoredEpisodeStatus(
        doc.episode,
        getEpisodeStatus,
      );
      exportBaselineRef.current = {
        signature: editableContentSignature(state.edl),
        clean: isRestoredBaselineClean(restoredStatus),
      };
      undoStack.clear();
      clipboardRef.current = { items: [] };
      setSplitToolActive(false);
      setRenameTarget(null);
      setPitchSpeedTarget(null);
      setTrackRenameTarget(null);
      setResampleTrackTarget(null);

      const metaMap = buildRestoredSourceMetaMap(doc.sources, state.edl.clips);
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
          expectedById.set(
            meta.fileId,
            expectedSourceChecksum(doc.sources, meta),
          );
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
          const computePercent = (): number =>
            computeReimportPercent(totals, dones);
          setReimportState({ status: "loading", percent: 0, error: null });
          setLoadingStatus(null);
          const sessions: SourceDownloadSession[] = [];
          try {
            for (const meta of metas) {
              const metadataError = missingSourceMetadataMessage(meta);
              if (metadataError) throw new Error(metadataError);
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
                      withReimportPercent(prev, percent),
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
              withReimportPercent(prev, initialPercent),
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
                message: `reimport-engine-configure-failed: ${errorMessage(err)}`,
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
            const message = errorText(err);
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
        metas.map((meta) =>
          restoreSource(meta, {
            verifyDrive: true,
            expected: expectedSourceChecksum(doc.sources, meta),
          }),
        ),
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
          message: `restore-engine-configure-failed: ${errorMessage(err)}`,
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
      const message = errorText(err);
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
    activeProjectRef,
    autosaveReadyRef,
    buildBusyRef,
    buildQueueRef,
    clipboardRef,
    editorSettingsRef,
    edlRef,
    enginePollRef,
    episodeNumberRef,
    exportBaselineRef,
    lastSourceRefsKeyRef,
    loadAbortRef,
    playheadRef,
    projectReadyRef,
    reimportBlockingRef,
    reimportRunRef,
    restoringProjectRef,
    restoringSourcesRef,
    selectionRef,
    sessionsRef,
    setAutosaveReady,
    setCurrentEpisode,
    setEdl,
    setIsPlaying,
    setLoadingStatus,
    setPitchSpeedTarget,
    setPlayheadFrame,
    setProjectError,
    setProjectReady,
    setReimportState,
    setRenameTarget,
    setResampleTrackTarget,
    setSelection,
    setSources,
    setSplitToolActive,
    setTrackRenameTarget,
    setView,
    setWaveformVersion,
    sourceMetasRef,
    sourcesRef,
    viewRef,
    waveformDoneRef,
    waveformStartAtRef,
  ]);

  useEffect(() => {
    if (restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    void restoreSavedProject();
  }, [restoreSavedProject, restoreStartedRef]);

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
            message: `autosave-failed: ${errorMessage(err)}`,
          });
        }
      });
    await autosaveChainRef.current;
  }, [
    activeProjectRef,
    autosaveChainRef,
    edlRef,
    episodeNumberRef,
    playheadRef,
    reimportBlockingRef,
    selectionRef,
    viewRef,
  ]);

  useEffect(() => {
    if (!autosaveReady) return;
    const timer = setTimeout(() => {
      void persistProject();
    }, AUTOSAVE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [edl, view, playheadFrame, selection, autosaveReady, persistProject]);

  return { persistProject };
}
