import { useDriveStore } from "../store/driveStore";
import { usePlayerStore } from "../store/playerStore";
import { hasActiveUserIntent } from "../hooks/player/playbackIntent";
import { captureError } from "./errorLog";
import { backoffDelay, sleep as defaultSleep } from "./retryDelay";
import {
  fetchTelegramAudioPage,
  isTelegramTrack,
  normalizeTelegramError,
  type TelegramAudioPage,
  type TelegramAudioTrack,
  type TelegramErrorCode,
  type TelegramManifestPage,
} from "./telegram";
import { saveTelegramManifests } from "./telegramManifestIndex";
import {
  countTelegramTopicTracks,
  countTelegramTracks,
  getTelegramScanState,
  getTelegramTopicScanState,
  saveTelegramScanState,
  saveTelegramTopicScanState,
  saveTelegramTracks,
} from "./telegramIndex";
import type { TelegramScanRow, TelegramTopicScanRow } from "../db/db";

export const DEFAULT_TELEGRAM_SCAN_PAGE_DELAY_MS = 750;
/** Bounded document pages per scan so a huge chat cannot scan forever. */
export const DEFAULT_MAX_MANIFEST_SCAN_PAGES = 50;
const DEFAULT_PAUSE_POLL_MS = 500;
const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
const FLOOD_WAIT_CHUNK_MS = 1000;
const TRANSIENT_CODES: ReadonlySet<TelegramErrorCode> = new Set([
  "network",
  "server_error",
]);
const SOURCE = "telegramScanner";

export interface TelegramScanProgress {
  peerId: string;
  /** Present only for forum topic scans. */
  topicId?: number;
  phase: "scanning" | "waiting" | "paused" | "done" | "error";
  /** Total cached tracks for this peer/topic after the latest page. */
  indexedCount: number;
  /** Remaining flood-wait seconds (only on phase "waiting"). */
  waitSeconds?: number;
  errorCode?: string;
  mode: "initial" | "incremental";
}

export interface ScanTelegramChannelOptions {
  accountId: string;
  peerId: string;
  /** Forum topic id; omit for non-forum channels (flat scan). */
  topicId?: number | null;
  fetchPage?: (
    peerId: string,
    opts: {
      offsetId?: number | null;
      minId?: number | null;
      topicId?: number | null;
    },
  ) => Promise<TelegramAudioPage>;
  /** When provided, a best-effort manifest document pass runs after audio. */
  fetchManifestPage?: (
    peerId: string,
    opts: {
      offsetId?: number | null;
      minId?: number | null;
      topicId?: number | null;
    },
  ) => Promise<TelegramManifestPage>;
  maxManifestPages?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  shouldPause?: () => boolean;
  onProgress?: (progress: TelegramScanProgress) => void;
  signal?: AbortSignal;
  pageDelayMs?: number;
  pausePollMs?: number;
  maxTransientRetries?: number;
}

export function defaultShouldPauseScan(): boolean {
  const player = usePlayerStore.getState();
  const drive = useDriveStore.getState();
  const telegramPlayback =
    player.currentTrack !== null &&
    isTelegramTrack(player.currentTrack) &&
    (player.isPlaying || player.isDownloading);
  return telegramPlayback || hasActiveUserIntent() || drive.isLoadingTracks;
}

function maxMessageId(tracks: readonly TelegramAudioTrack[]): number {
  let max = 0;
  for (const track of tracks) {
    if (track.messageId > max) max = track.messageId;
  }
  return max;
}

function classifyError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(classifyError(err));
}

export async function scanTelegramChannel(
  options: ScanTelegramChannelOptions,
): Promise<"done" | "aborted"> {
  const {
    accountId,
    peerId,
    fetchPage = fetchTelegramAudioPage,
    fetchManifestPage,
    sleep = defaultSleep,
    shouldPause = defaultShouldPauseScan,
    onProgress,
    signal,
  } = options;
  const topicId = options.topicId ?? null;
  const hasTopic = topicId !== null;
  const topicField = hasTopic ? { topicId } : {};
  const pageDelayMs = Math.max(
    0,
    options.pageDelayMs ?? DEFAULT_TELEGRAM_SCAN_PAGE_DELAY_MS,
  );
  const pausePollMs = Math.max(0, options.pausePollMs ?? DEFAULT_PAUSE_POLL_MS);
  const maxTransientRetries = Math.max(
    0,
    options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES,
  );

  const isAborted = (): boolean => signal?.aborted === true;
  const emit = (progress: TelegramScanProgress): void => {
    onProgress?.(progress);
  };
  const wait = async (ms: number): Promise<boolean> => {
    if (isAborted()) return false;
    try {
      await sleep(ms, signal);
    } catch (err: unknown) {
      if (isAborted()) return false;
      void captureError({
        level: "warn",
        source: SOURCE,
        message: `sleep-failed: ${classifyError(err)}`,
      });
      throw toError(err);
    }
    return !isAborted();
  };

  const savedState = hasTopic
    ? await getTelegramTopicScanState(accountId, peerId, topicId)
    : await getTelegramScanState(accountId, peerId);
  // Scan states written before modified-time extraction lack this marker; run
  // one full pass from the newest message to backfill dates on existing rows.
  const needsDateBackfill =
    savedState !== null && savedState.datesBackfilled === undefined;
  const mode: "initial" | "incremental" =
    needsDateBackfill || savedState?.initialComplete !== true
      ? "initial"
      : "incremental";
  let indexedCount = hasTopic
    ? await countTelegramTopicTracks(accountId, peerId, topicId)
    : await countTelegramTracks(accountId, peerId);
  let highestMessageId = savedState?.highestMessageId ?? 0;
  let cursor: number | null =
    mode === "initial"
      ? needsDateBackfill
        ? null
        : (savedState?.nextOffsetId ?? null)
      : null;
  // Incremental passes always start from the persisted watermark. It is never
  // raised in the DB until the whole pass completes, so an interruption
  // re-fetches from the old watermark instead of skipping newer messages.
  const minId: number | null =
    mode === "incremental" && highestMessageId > 0 ? highestMessageId : null;
  let maxSeenThisPass = highestMessageId;

  const waitWhilePaused = async (): Promise<"ok" | "aborted"> => {
    while (shouldPause()) {
      if (isAborted()) return "aborted";
      emit({ peerId, ...topicField, phase: "paused", indexedCount, mode });
      const resumed = await wait(pausePollMs);
      if (!resumed) return "aborted";
    }
    return "ok";
  };

  const persistState = async (fields: {
    initialComplete: boolean;
    highestMessageId: number;
    nextOffsetId: number | null;
    updatedAt: number;
    datesBackfilled: boolean;
  }): Promise<void> => {
    if (hasTopic) {
      const state: TelegramTopicScanRow = {
        accountId,
        peerId,
        topicId,
        ...fields,
      };
      await saveTelegramTopicScanState(state);
      return;
    }
    const state: TelegramScanRow = {
      accountId,
      peerId,
      ...fields,
    };
    await saveTelegramScanState(state);
  };

  const fetchPageWithRecovery = async (): Promise<
    { kind: "page"; page: TelegramAudioPage } | { kind: "aborted" }
  > => {
    let transientRetries = 0;
    for (;;) {
      if (isAborted()) return { kind: "aborted" };
      const pauseOutcome = await waitWhilePaused();
      if (pauseOutcome === "aborted") return { kind: "aborted" };
      if (isAborted()) return { kind: "aborted" };
      try {
        const page = await fetchPage(peerId, {
          offsetId: cursor,
          minId,
          ...(hasTopic ? { topicId } : {}),
        });
        if (isAborted()) return { kind: "aborted" };
        return { kind: "page", page };
      } catch (err: unknown) {
        if (isAborted()) return { kind: "aborted" };
        const normalized = normalizeTelegramError(err);
        if (
          normalized.code === "flood_wait" &&
          (normalized.retryAfterSecs ?? 0) > 0
        ) {
          let remainingMs = (normalized.retryAfterSecs ?? 0) * 1000;
          while (remainingMs > 0) {
            if (isAborted()) return { kind: "aborted" };
            const waitSeconds = Math.ceil(remainingMs / 1000);
            emit({
              peerId,
              ...topicField,
              phase: "waiting",
              indexedCount,
              waitSeconds,
              mode,
            });
            const chunkMs = Math.min(FLOOD_WAIT_CHUNK_MS, remainingMs);
            const waited = await wait(chunkMs);
            if (!waited) return { kind: "aborted" };
            remainingMs -= chunkMs;
          }
          continue;
        }
        if (
          TRANSIENT_CODES.has(normalized.code) &&
          transientRetries < maxTransientRetries
        ) {
          const delayMs = backoffDelay(transientRetries);
          transientRetries += 1;
          const waited = await wait(delayMs);
          if (!waited) return { kind: "aborted" };
          continue;
        }
        emit({
          peerId,
          ...topicField,
          phase: "error",
          indexedCount,
          errorCode: normalized.code,
          mode,
        });
        throw normalized;
      }
    }
  };

  const runManifestPass = async (): Promise<"done" | "aborted"> => {
    if (fetchManifestPage === undefined) return "done";
    const maxPages = Math.max(
      1,
      options.maxManifestPages ?? DEFAULT_MAX_MANIFEST_SCAN_PAGES,
    );
    let manifestCursor: number | null = null;
    let pages = 0;
    while (pages < maxPages) {
      if (isAborted()) return "aborted";
      const pauseOutcome = await waitWhilePaused();
      if (pauseOutcome === "aborted") return "aborted";
      let transientRetries = 0;
      let page: TelegramManifestPage | null = null;
      for (;;) {
        if (isAborted()) return "aborted";
        try {
          page = await fetchManifestPage(peerId, {
            offsetId: manifestCursor,
            minId: null,
            ...(hasTopic ? { topicId } : {}),
          });
          if (isAborted()) return "aborted";
          break;
        } catch (err: unknown) {
          if (isAborted()) return "aborted";
          const normalized = normalizeTelegramError(err);
          if (
            normalized.code === "flood_wait" &&
            (normalized.retryAfterSecs ?? 0) > 0
          ) {
            let remainingMs = (normalized.retryAfterSecs ?? 0) * 1000;
            while (remainingMs > 0) {
              if (isAborted()) return "aborted";
              emit({
                peerId,
                ...topicField,
                phase: "waiting",
                indexedCount,
                waitSeconds: Math.ceil(remainingMs / 1000),
                mode,
              });
              const chunkMs = Math.min(FLOOD_WAIT_CHUNK_MS, remainingMs);
              const waited = await wait(chunkMs);
              if (!waited) return "aborted";
              remainingMs -= chunkMs;
            }
            continue;
          }
          if (
            TRANSIENT_CODES.has(normalized.code) &&
            transientRetries < maxTransientRetries
          ) {
            const delayMs = backoffDelay(transientRetries);
            transientRetries += 1;
            const waited = await wait(delayMs);
            if (!waited) return "aborted";
            continue;
          }
          // Manifest scanning is best-effort: a transport error here must
          // never fail the audio scan or drop already-indexed rows.
          void captureError({
            level: "warn",
            source: SOURCE,
            message: `manifest-scan-failed: ${normalized.code}`,
          });
          return "done";
        }
      }
      const items = hasTopic
        ? page.manifests.map((item) => ({
            ...item,
            topicId: item.topicId ?? topicId,
          }))
        : page.manifests;
      const rawMediaTracks = page.mediaTracks ?? [];
      const mediaTracks = hasTopic
        ? rawMediaTracks.map((track) => ({
            ...track,
            topicId: track.topicId ?? topicId,
          }))
        : rawMediaTracks;
      try {
        await saveTelegramManifests(accountId, peerId, items);
        if (mediaTracks.length > 0) {
          await saveTelegramTracks(accountId, peerId, mediaTracks);
          indexedCount = hasTopic
            ? await countTelegramTopicTracks(accountId, peerId, topicId)
            : await countTelegramTracks(accountId, peerId);
        }
      } catch (err: unknown) {
        void captureError({
          level: "warn",
          source: SOURCE,
          message: `manifest-save-failed: ${classifyError(err)}`,
        });
        return "done";
      }
      pages += 1;
      const nextOffsetId = page.nextOffsetId ?? null;
      if (nextOffsetId === null) return "done";
      manifestCursor = nextOffsetId;
      const throttled = await wait(pageDelayMs);
      if (!throttled) return "aborted";
    }
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `manifest-scan-page-cap: ${String(maxPages)}`,
    });
    return "done";
  };

  for (;;) {
    if (isAborted()) return "aborted";
    const fetched = await fetchPageWithRecovery();
    if (fetched.kind === "aborted") return "aborted";
    const page = fetched.page;
    const pageTracks = hasTopic
      ? page.tracks.map((track) => ({
          ...track,
          topicId: track.topicId ?? topicId,
        }))
      : page.tracks;
    await saveTelegramTracks(accountId, peerId, pageTracks);
    indexedCount = hasTopic
      ? await countTelegramTopicTracks(accountId, peerId, topicId)
      : await countTelegramTracks(accountId, peerId);
    const pageMax = maxMessageId(page.tracks);
    const nextOffsetId = page.nextOffsetId ?? null;
    const isLast = nextOffsetId === null;
    const now = Date.now();

    if (mode === "initial") {
      highestMessageId = Math.max(highestMessageId, pageMax);
      await persistState({
        initialComplete: isLast,
        highestMessageId,
        nextOffsetId: isLast ? null : nextOffsetId,
        updatedAt: now,
        datesBackfilled: isLast,
      });
    } else {
      maxSeenThisPass = Math.max(maxSeenThisPass, pageMax);
      if (isLast) {
        await persistState({
          initialComplete: true,
          highestMessageId: Math.max(highestMessageId, maxSeenThisPass),
          nextOffsetId: null,
          updatedAt: now,
          datesBackfilled: true,
        });
      }
    }

    emit({ peerId, ...topicField, phase: "scanning", indexedCount, mode });
    if (isLast) {
      const manifestOutcome = await runManifestPass();
      if (manifestOutcome === "aborted") return "aborted";
      emit({ peerId, ...topicField, phase: "done", indexedCount, mode });
      return "done";
    }
    cursor = nextOffsetId;
    const throttled = await wait(pageDelayMs);
    if (!throttled) return "aborted";
  }
}
