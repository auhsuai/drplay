import {
  AUDIO_DOWNLOAD_CHUNK_SIZE,
  SourceDownloadSession,
} from "../../../../../audioEditor/driveDownload";
import type { Edl } from "../../../../../audioEditor/edl";
import {
  engineConfigure,
  openSource,
  type OpenSourceInfo,
  type SourceMeta,
} from "../../../../../audioEditor/native";
import { buildEngineConfig } from "../../../../../audioEditor/project";
import { captureError } from "../../../../../utils/errorLog";
import { showErrorToast } from "../../../../../utils/simpleToast";
import { errorMessage, errorText } from "../../editorModel";
import {
  computeReimportPercent,
  missingSourceMetadataMessage,
  withReimportPercent,
} from "../../projectModel";
import { isSignalAborted } from "../../sourceModel";
import type { UseProjectRestoreInput } from "./types";

type ReimportRunnerDeps = Pick<
  UseProjectRestoreInput,
  | "sessionsRef"
  | "buildQueueRef"
  | "buildBusyRef"
  | "waveformDoneRef"
  | "restoringSourcesRef"
  | "reimportBlockingRef"
  | "reimportRunRef"
  | "sourcesRef"
  | "lastSourceRefsKeyRef"
  | "projectReadyRef"
  | "activeProjectRef"
  | "autosaveReadyRef"
  | "setReimportState"
  | "setLoadingStatus"
  | "setSources"
  | "setProjectReady"
  | "setAutosaveReady"
  | "setCurrentEpisode"
  | "setProjectError"
  | "resolveAccessToken"
  | "queueSourceRefsSync"
  | "schedulePeakBuild"
  | "maybeShowRetentionNotice"
>;

export interface ReimportContext {
  metas: SourceMeta[];
  expectedById: Map<string, { md5: string; sizeBytes: number }>;
  refs: readonly { sourceId: string; count: number }[];
  refsKey: string;
  controller: AbortController;
  edl: Edl;
  episode: number | null;
}

export function createReimportRunner(
  deps: ReimportRunnerDeps,
  context: ReimportContext,
): () => Promise<void> {
  const {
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
  } = deps;
  const { metas, expectedById, refs, refsKey, controller, edl, episode } =
    context;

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
    const computePercent = (): number => computeReimportPercent(totals, dones);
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
        throw new Error("Sign in to Google Drive to reimport workspace files");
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
              setReimportState((prev) => withReimportPercent(prev, percent));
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
      setReimportState((prev) => withReimportPercent(prev, initialPercent));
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
        const queue = buildQueueRef.current.get(session.meta.fileId) ?? [];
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
        await engineConfigure(buildEngineConfig(edl));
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
      setCurrentEpisode(episode);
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

  return runReimport;
}
