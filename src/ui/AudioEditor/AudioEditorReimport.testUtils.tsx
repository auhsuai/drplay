import { act, screen } from "@testing-library/react";
import { expect } from "vitest";
import { createEdl } from "../../audioEditor/edl";
import { createProjectDocument } from "../../audioEditor/projectStore";
import { DEFAULT_EDITOR_SETTINGS, EDITOR_SETTINGS_KEY } from "../../audioEditor/settings";
import { engineState, peaksResponse } from "./testUtils";

const TRACK_SRC_FORMAT = {
  format: "flac",
  channels: 2,
  sampleRate: 48000,
  bitDepth: 24,
  durationFrames: 144000n,
  sizeBytes: 2000,
  md5: "md5-src-271",
};
const TRACK_DUB_FORMAT = {
  format: "mp3",
  channels: 1,
  sampleRate: 44100,
  bitDepth: null,
  durationFrames: 88200n,
  sizeBytes: 1000,
  md5: "md5-dub-271",
};

export function buildSavedProject(options?: { missingDubMeta?: boolean }): {
  docJson: string;
} {
  const edl = createEdl({
    sampleRate: 48000,
    tracks: [
      {
        id: "t-src",
        name: "Source",
        volumeDb: 0,
        muted: false,
        solo: false,
        format: TRACK_SRC_FORMAT,
      },
      {
        id: "t-dub",
        name: "Dub",
        volumeDb: -2,
        muted: false,
        solo: false,
        format: TRACK_DUB_FORMAT,
      },
    ],
    clips: [
      {
        id: "clip-src-1",
        name: "271 cut",
        sourceName: "271.flac",
        trackId: "t-src",
        startFrame: 0n,
        durationFrames: 48000n,
        offsetFrames: 12000n,
        sourceId: "src-271",
        sourceFormat: TRACK_SRC_FORMAT,
      },
      {
        id: "clip-dub-1",
        name: "271 dub join",
        sourceName: "271-dub.mp3",
        trackId: "t-dub",
        startFrame: 48000n,
        durationFrames: 24000n,
        offsetFrames: 6000n,
        sourceId: "dub-271",
        sourceFormat: TRACK_DUB_FORMAT,
      },
    ],
  });
  edl.selectedTrackId = "t-src";
  edl.selectedClipIds = ["clip-src-1"];
  const doc = createProjectDocument({
    episode: 271,
    edl,
    view: { framesPerPixel: 600, viewStartFrame: 0n },
    playheadFrame: 48000n,
    selection: { startFrame: 48000n, endFrame: 96000n, trackIds: ["t-src"] },
    savedAt: 1_700_000_000_000,
  });
  if (options?.missingDubMeta) {
    doc.sources = doc.sources.map((source) =>
      source.id === "dub-271" ? { ...source, name: "", sizeBytes: 0 } : source,
    );
  }
  return { docJson: JSON.stringify(doc) };
}

export interface InvokeOptions {
  projectJson: string;
  localComplete: boolean;
  chunkCounts?: Record<string, number>;
  holdDownloads?: boolean;
  failOnce?: {
    sourceId: string;
    chunkIndex: number;
    code: string;
    message: string;
  };
}

export function installInvoke(
  invokeMock: {
    mockImplementation: (
      fn: (cmd: string, args?: Record<string, unknown>) => unknown,
    ) => unknown;
  },
  options: InvokeOptions,
) {
  const chunkCounts = options.chunkCounts ?? { "src-271": 2, "dub-271": 2 };
  const done = new Map<string, Set<number>>();
  for (const id of Object.keys(chunkCounts)) {
    const set = new Set<number>();
    if (options.localComplete) {
      for (let i = 0; i < (chunkCounts[id] ?? 0); i++) set.add(i);
    }
    done.set(id, set);
  }
  let failRemaining = options.failOnce ? 1 : 0;
  const waiters: Array<{
    sourceId: string;
    chunkIndex: number;
    resolve: () => void;
  }> = [];
  const completeDownload = (sourceId: string, chunkIndex: number) => {
    const set = done.get(sourceId) ?? new Set<number>();
    done.set(sourceId, set);
    set.add(chunkIndex);
    const doneChunks = [...set].sort((a, b) => a - b);
    return {
      chunkIndex,
      doneChunks,
      complete: doneChunks.length >= (chunkCounts[sourceId] ?? 0),
    };
  };
  invokeMock.mockImplementation(
    async (cmd: string, args?: Record<string, unknown>) => {
      await Promise.resolve();
      switch (cmd) {
        case "audio_editor_load_project":
          return {
            content: options.projectJson,
            source: "main",
            recovered: false,
            mainCorrupted: false,
            error: null,
          };
        case "audio_editor_save_project":
        case "audio_editor_dispose":
        case "audio_editor_enter_workspace":
        case "audio_editor_leave_workspace":
        case "audio_editor_set_workspace_retention":
        case "audio_editor_set_view_pins":
        case "audio_editor_release_owner":
        case "audio_editor_release_source":
          return undefined;
        case "audio_editor_sweep_workspaces":
          return { expired: [] };
        case "audio_editor_prepare_source": {
          const meta = args?.meta as { fileId?: string; sizeBytes?: number };
          if (!meta.fileId || !(Number(meta.sizeBytes) > 0)) {
            throw Object.assign(new Error("invalid source metadata"), {
              code: "invalid_source",
            });
          }
          const count = chunkCounts[meta.fileId] ?? 2;
          const set = done.get(meta.fileId) ?? new Set<number>();
          done.set(meta.fileId, set);
          const doneChunks = [...set].sort((a, b) => a - b);
          return {
            fileId: meta.fileId,
            path: `C:/tmp/${meta.fileId}`,
            chunkSize: 6 * 1024 * 1024,
            chunkCount: count,
            doneChunks,
            complete: doneChunks.length >= count,
          };
        }
        case "audio_editor_download_chunk": {
          const meta = args?.meta as { fileId: string };
          const chunkIndex = Number(args?.chunkIndex);
          const fail = options.failOnce;
          if (
            fail &&
            failRemaining > 0 &&
            fail.sourceId === meta.fileId &&
            fail.chunkIndex === chunkIndex
          ) {
            failRemaining--;
            throw Object.assign(new Error(fail.message), { code: fail.code });
          }
          if (options.holdDownloads) {
            return new Promise((resolve) => {
              waiters.push({
                sourceId: meta.fileId,
                chunkIndex,
                resolve: () => {
                  resolve(completeDownload(meta.fileId, chunkIndex));
                },
              });
            });
          }
          return completeDownload(meta.fileId, chunkIndex);
        }
        case "audio_editor_open_source": {
          const sourceId = args?.sourceId as string;
          const isDub = sourceId === "dub-271";
          return {
            sourceId,
            format: isDub ? "mp3" : "flac",
            channels: isDub ? 1 : 2,
            sampleRate: isDub ? 44100 : 48000,
            bitDepth: isDub ? null : 24,
            durationFrames: isDub ? 88200 : 144000,
            sizeBytes: isDub ? 1000 : 2000,
            md5: isDub ? "md5-dub-271" : "md5-src-271",
            seekAnchors: 3,
            peaksCached: false,
          };
        }
        case "audio_editor_engine_device_info":
          return { sampleRate: 48000, channels: 2 };
        case "audio_editor_engine_configure":
        case "audio_editor_engine_update_tracks":
          return engineState(0, false);
        case "audio_editor_engine_play":
          return engineState(Number(args?.startFrame ?? 0), true);
        case "audio_editor_engine_pause":
          return engineState(48000, false);
        case "audio_editor_engine_seek":
          return engineState(Number(args?.frame ?? 0), false);
        case "audio_editor_engine_state":
          return engineState(0, false);
        case "audio_editor_decode_chunk":
          return true;
        case "audio_editor_build_peaks_step":
          return { readyBuckets: 10, totalBuckets: 10, fullyReady: true };
        case "audio_editor_peaks_range":
          return peaksResponse(
            Number(args?.levelFrames ?? 256),
            Number(args?.startFrame ?? 0),
            Number(args?.endFrame ?? 0),
          );
        case "audio_editor_chunk_for_frame":
          return 0;
        case "audio_editor_sync_source_refs":
          return { missing: [] };
        default:
          throw new Error(`unexpected command ${cmd}`);
      }
    },
  );
  return {
    waiters,
    done,
    resolveDownload: async (sourceId: string, chunkIndex: number) => {
      const index = waiters.findIndex(
        (w) => w.sourceId === sourceId && w.chunkIndex === chunkIndex,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      const [waiter] = waiters.splice(index, 1);
      await act(async () => {
        waiter?.resolve();
        await Promise.resolve();
      });
    },
  };
}

export function disableEditorSettings(): void {
  localStorage.clear();
  localStorage.setItem(
    EDITOR_SETTINGS_KEY,
    JSON.stringify({
      ...DEFAULT_EDITOR_SETTINGS,
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: false,
    }),
  );
}

export function readEdlState(): unknown {
  return JSON.parse(
    screen.getByTestId("editor-edl-state").textContent ?? "{}",
  ) as unknown;
}

export function progressValue(label: string): string | null {
  return screen
    .getByRole("progressbar", { name: label })
    .getAttribute("aria-valuenow");
}

