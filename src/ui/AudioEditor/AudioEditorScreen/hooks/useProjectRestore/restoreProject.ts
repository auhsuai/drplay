import { getEpisodeStatus } from "../../../../../audioEditor/episodeStatus";
import {
  disposeEditor,
  engineConfigure,
  enterEditorWorkspace,
  prepareSource,
  type SourceMeta,
} from "../../../../../audioEditor/native";
import { buildEngineConfig } from "../../../../../audioEditor/project";
import {
  loadProjectDocument,
  projectDocumentToState,
  ProjectStoreError,
} from "../../../../../audioEditor/projectStore";
import {
  audioEditorWorkspaceId,
  resolveWorkspaceRetentionSeconds,
} from "../../../../../audioEditor/settings";
import { captureError } from "../../../../../utils/errorLog";
import {
  showErrorToast,
  showInfoToast,
} from "../../../../../utils/simpleToast";
import {
  editableContentSignature,
  errorMessage,
  errorText,
} from "../../editorModel";
import {
  buildRestoredSourceMetaMap,
  expectedSourceChecksum,
  isRestoredBaselineClean,
  restoredEpisodeStatus,
  restoredWorkspaceName,
} from "../../projectModel";
import { isSignalAborted, sourceRefsForEdl } from "../../sourceModel";
import { createReimportRunner } from "./reimportSources";
import type { UseProjectRestoreInput } from "./types";

type RestoreProjectDeps = Pick<
  UseProjectRestoreInput,
  | "restoringProjectRef"
  | "loadAbortRef"
  | "sessionsRef"
  | "buildQueueRef"
  | "buildBusyRef"
  | "waveformDoneRef"
  | "restoringSourcesRef"
  | "enginePollRef"
  | "projectReadyRef"
  | "editorSettingsRef"
  | "sourcesRef"
  | "waveformStartAtRef"
  | "autosaveReadyRef"
  | "activeProjectRef"
  | "edlRef"
  | "viewRef"
  | "playheadRef"
  | "selectionRef"
  | "episodeNumberRef"
  | "exportBaselineRef"
  | "reimportBlockingRef"
  | "reimportRunRef"
  | "sourceMetasRef"
  | "lastSourceRefsKeyRef"
  | "setIsPlaying"
  | "setProjectReady"
  | "setCurrentEpisode"
  | "setSources"
  | "setWaveformVersion"
  | "setAutosaveReady"
  | "setEdl"
  | "setView"
  | "setSelection"
  | "setPlayheadFrame"
  | "setSplitToolActive"
  | "setRenameTarget"
  | "setPitchSpeedTarget"
  | "setTrackRenameTarget"
  | "setResampleTrackTarget"
  | "setLoadingStatus"
  | "setReimportState"
  | "setProjectError"
  | "undoStack"
  | "clipboardRef"
  | "resolveAccessToken"
  | "queueSourceRefsSync"
  | "restoreSource"
  | "schedulePeakBuild"
  | "maybeShowRetentionNotice"
>;

export async function runRestoreProject({
  restoringProjectRef,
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
  undoStack,
  clipboardRef,
  resolveAccessToken,
  queueSourceRefsSync,
  restoreSource,
  schedulePeakBuild,
  maybeShowRetentionNotice,
}: RestoreProjectDeps): Promise<void> {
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
    const restoredStatus = restoredEpisodeStatus(doc.episode, getEpisodeStatus);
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
      const runReimport = createReimportRunner(
        {
          sessionsRef,
          buildQueueRef,
          buildBusyRef,
          waveformDoneRef,
          restoringSourcesRef,
          reimportBlockingRef,
          reimportRunRef,
          sourcesRef,
          lastSourceRefsKeyRef,
          projectReadyRef,
          activeProjectRef,
          autosaveReadyRef,
          setReimportState,
          setLoadingStatus,
          setSources,
          setProjectReady,
          setAutosaveReady,
          setCurrentEpisode,
          setProjectError,
          resolveAccessToken,
          queueSourceRefsSync,
          schedulePeakBuild,
          maybeShowRetentionNotice,
        },
        {
          metas,
          expectedById,
          refs,
          refsKey,
          controller,
          edl: state.edl,
          episode: doc.episode,
        },
      );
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
}
