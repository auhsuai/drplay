import { useCallback, type Dispatch, type SetStateAction } from "react";
import {
  AUDIO_DOWNLOAD_CHUNK_SIZE,
  SourceDownloadSession,
} from "../../../../audioEditor/driveDownload";
import type { Edl } from "../../../../audioEditor/edl";
import type {
  OpenSourceInfo,
  SourceMeta,
  SourceRefCount,
} from "../../../../audioEditor/native";
import {
  buildPeaksStep,
  chunkForFrame,
  openSource,
  syncSourceRefs,
} from "../../../../audioEditor/native";
import { checkSourceOnDrive } from "../../../../audioEditor/projectStore";
import { captureError } from "../../../../utils/errorLog";
import { errorMessage } from "../editorModel";
import { driveSourceCheckError, headerChunksFor } from "../sourceModel";
import type { LoadMetrics } from "./types";

const PEAK_BUILD_BATCH = 4;

export interface RestoreSourceOptions {
  expected?: { md5: string; sizeBytes: number };
  verifyDrive?: boolean;
}

export interface RestoreSourceOutcome {
  ok: boolean;
  error?: string;
}

export interface UseSourcesInput {
  projectReadyRef: { current: boolean };
  edlRef: { current: Edl };
  sessionsRef: { current: SourceDownloadSession[] };
  buildQueueRef: { current: Map<string, number[]> };
  buildBusyRef: { current: Set<string> };
  loadAbortRef: { current: AbortController | null };
  waveformDoneRef: { current: Set<string> };
  waveformStartAtRef: { current: number };
  sourcesRef: { current: Record<string, OpenSourceInfo> };
  restoringSourcesRef: { current: Set<string> };
  lastSourceRefsKeyRef: { current: string };
  sourceRefsChainRef: { current: Promise<void> };
  sourceMetasRef: { current: Record<string, SourceMeta> };
  resolveAccessToken: (force: boolean) => Promise<string | null>;
  setWaveformVersion: Dispatch<SetStateAction<number>>;
  setSources: Dispatch<SetStateAction<Record<string, OpenSourceInfo>>>;
  setLoadMetrics: Dispatch<SetStateAction<LoadMetrics>>;
}

export function useSources({
  projectReadyRef,
  edlRef,
  sessionsRef,
  buildQueueRef,
  buildBusyRef,
  loadAbortRef,
  waveformDoneRef,
  waveformStartAtRef,
  sourcesRef,
  restoringSourcesRef,
  lastSourceRefsKeyRef,
  sourceRefsChainRef,
  sourceMetasRef,
  resolveAccessToken,
  setWaveformVersion,
  setSources,
  setLoadMetrics,
}: UseSourcesInput) {
  const prioritizeDownloadsAt = useCallback(
    (timelineFrame: number) => {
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
    },
    [edlRef, projectReadyRef, sessionsRef],
  );

  const schedulePeakBuild = useCallback(
    (sourceId: string): void => {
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
              message: `peaks-build-failed: ${errorMessage(err)}`,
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
    },
    [
      buildBusyRef,
      buildQueueRef,
      loadAbortRef,
      setLoadMetrics,
      setWaveformVersion,
      sourcesRef,
      waveformDoneRef,
      waveformStartAtRef,
    ],
  );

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
          const driveError = driveSourceCheckError(meta.name, check);
          if (driveError) return { ok: false, error: driveError };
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
        const message = errorMessage(err);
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
    [
      resolveAccessToken,
      schedulePeakBuild,
      buildQueueRef,
      lastSourceRefsKeyRef,
      restoringSourcesRef,
      sessionsRef,
      setSources,
      setWaveformVersion,
      sourcesRef,
    ],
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
              message: `source-refs-sync-failed: ${errorMessage(err)}`,
            });
          }
        });
      sourceRefsChainRef.current = next;
      return next;
    },
    [restoreSource, sourceMetasRef, sourceRefsChainRef],
  );

  return {
    prioritizeDownloadsAt,
    schedulePeakBuild,
    restoreSource,
    queueSourceRefsSync,
  };
}
