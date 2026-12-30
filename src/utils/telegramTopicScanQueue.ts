import type { TelegramTopicRow } from "../db/db";
import { captureError } from "./errorLog";
import { fetchTelegramManifestPage, normalizeTelegramError } from "./telegram";
import { listTelegramTopics } from "./telegramIndex";
import {
  scanTelegramChannel,
  type TelegramScanProgress,
} from "./telegramScanner";

const SOURCE = "telegramTopicScanQueue";

export interface TopicScanSnapshot {
  progress: TelegramScanProgress | null;
  running: boolean;
  errorCode: string | null;
}

interface TopicRun {
  topicId: number;
  controller: AbortController;
  snapshot: TopicScanSnapshot;
  finished: boolean;
}

interface TopicQueue {
  key: string;
  accountId: string;
  peerId: string;
  active: TopicRun | null;
  pending: number[];
  listeners: Map<number, Set<(snapshot: TopicScanSnapshot) => void>>;
  episodeTopics: Set<number>;
  episodeToken: number;
  backgroundRequested: boolean;
  halted: boolean;
}

const queues = new Map<string, TopicQueue>();

function queueKey(accountId: string, peerId: string): string {
  return `${accountId}\u0000${peerId}`;
}

function getOrCreateQueue(accountId: string, peerId: string): TopicQueue {
  const key = queueKey(accountId, peerId);
  const existing = queues.get(key);
  if (existing !== undefined) return existing;
  const queue: TopicQueue = {
    key,
    accountId,
    peerId,
    active: null,
    pending: [],
    listeners: new Map(),
    episodeTopics: new Set(),
    episodeToken: 0,
    backgroundRequested: false,
    halted: false,
  };
  queues.set(key, queue);
  return queue;
}

function notifyTopic(
  queue: TopicQueue,
  topicId: number,
  snapshot: TopicScanSnapshot,
): void {
  const listeners = queue.listeners.get(topicId);
  if (listeners === undefined) return;
  for (const listener of listeners) {
    listener(snapshot);
  }
}

function loadBackgroundTopics(queue: TopicQueue, token: number): void {
  void (async () => {
    try {
      const rows: TelegramTopicRow[] = await listTelegramTopics(
        queue.accountId,
        queue.peerId,
      );
      if (queue.episodeToken !== token) return;
      for (const row of rows) {
        if (row.deleted) continue;
        if (queue.episodeTopics.has(row.topicId)) continue;
        queue.episodeTopics.add(row.topicId);
        if (queue.active?.topicId === row.topicId) continue;
        if (!queue.pending.includes(row.topicId)) {
          queue.pending.push(row.topicId);
        }
      }
      if (!queue.halted && queue.active === null && queue.pending.length > 0) {
        startNextTopic(queue);
      }
    } catch (err: unknown) {
      if (queue.episodeToken !== token) return;
      const normalized = normalizeTelegramError(err);
      void captureError({
        level: "warn",
        source: SOURCE,
        message: `background-topics-load-failed: ${normalized.code}`,
      });
    }
  })();
}

function startNextTopic(queue: TopicQueue): void {
  if (queue.active !== null || queue.halted) return;
  const topicId = queue.pending.shift();
  if (topicId === undefined) return;
  const run: TopicRun = {
    topicId,
    controller: new AbortController(),
    snapshot: { progress: null, running: true, errorCode: null },
    finished: false,
  };
  queue.active = run;
  notifyTopic(queue, topicId, run.snapshot);
  void runTopicScan(queue, run);
}

async function runTopicScan(queue: TopicQueue, run: TopicRun): Promise<void> {
  try {
    await scanTelegramChannel({
      accountId: queue.accountId,
      peerId: queue.peerId,
      topicId: run.topicId,
      signal: run.controller.signal,
      fetchManifestPage: fetchTelegramManifestPage,
      onProgress: (progress) => {
        if (run.finished) return;
        const failed = progress.phase === "error";
        run.snapshot = {
          progress,
          running: !failed && progress.phase !== "done",
          errorCode: failed
            ? (progress.errorCode ?? null)
            : run.snapshot.errorCode,
        };
        notifyTopic(queue, run.topicId, run.snapshot);
      },
    });
    if (run.finished) return;
    if (run.snapshot.running) {
      const progress = run.snapshot.progress;
      run.snapshot = {
        progress: progress === null ? null : { ...progress, phase: "done" },
        running: false,
        errorCode: null,
      };
      notifyTopic(queue, run.topicId, run.snapshot);
    }
  } catch (err: unknown) {
    if (run.finished) return;
    queue.halted = true;
    const normalized = normalizeTelegramError(err);
    const progress = run.snapshot.progress;
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `topic-scan-failed: topic=${String(run.topicId)} code=${normalized.code}`,
    });
    run.snapshot = {
      progress:
        progress === null
          ? {
              peerId: queue.peerId,
              topicId: run.topicId,
              phase: "error",
              indexedCount: 0,
              errorCode: normalized.code,
              mode: "initial",
            }
          : { ...progress, phase: "error", errorCode: normalized.code },
      running: false,
      errorCode: normalized.code,
    };
    notifyTopic(queue, run.topicId, run.snapshot);
  } finally {
    if (!run.finished) {
      run.finished = true;
      if (queue.active === run) queue.active = null;
      startNextTopic(queue);
    }
  }
}

/**
 * Makes `topicId` the next topic to scan for this account+peer. If another
 * topic is scanning it is aborted (its per-page cursor is already persisted)
 * and re-queued right behind the requested topic. On the first open of an idle
 * queue this also queues every other cached topic as background work.
 */
export function prioritizeTelegramTopicScan(
  accountId: string,
  peerId: string,
  topicId: number,
): void {
  if (!Number.isInteger(topicId) || topicId <= 0) return;
  const queue = getOrCreateQueue(accountId, peerId);
  queue.halted = false;
  const isIdle = queue.active === null && queue.pending.length === 0;
  if (isIdle) {
    queue.episodeTopics = new Set();
    queue.backgroundRequested = false;
    queue.episodeToken += 1;
  }

  const active = queue.active;
  if (active !== null && active.topicId === topicId) {
    if (!queue.backgroundRequested) {
      queue.backgroundRequested = true;
      loadBackgroundTopics(queue, queue.episodeToken);
    }
    return;
  }
  if (active !== null) {
    active.finished = true;
    queue.active = null;
    if (!queue.pending.includes(active.topicId)) {
      queue.pending.unshift(active.topicId);
    }
    active.controller.abort();
  }
  queue.pending = queue.pending.filter((id) => id !== topicId);
  queue.pending.unshift(topicId);
  queue.episodeTopics.add(topicId);
  startNextTopic(queue);
  if (!queue.backgroundRequested) {
    queue.backgroundRequested = true;
    loadBackgroundTopics(queue, queue.episodeToken);
  }
}

export function subscribeTelegramTopicScan(
  accountId: string,
  peerId: string,
  topicId: number,
  listener: (snapshot: TopicScanSnapshot) => void,
): () => void {
  const queue = getOrCreateQueue(accountId, peerId);
  let listeners = queue.listeners.get(topicId);
  if (listeners === undefined) {
    listeners = new Set();
    queue.listeners.set(topicId, listeners);
  }
  listeners.add(listener);
  if (queue.active?.topicId === topicId) {
    listener(queue.active.snapshot);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) queue.listeners.delete(topicId);
  };
}

/** Stops all topic scans (logout/disconnect) and clears queue state. */
export function stopTelegramTopicScans(): void {
  for (const queue of queues.values()) {
    const run = queue.active;
    queue.pending = [];
    queue.active = null;
    if (run !== null) {
      run.finished = true;
      run.controller.abort();
    }
  }
  queues.clear();
}

export function __resetTelegramTopicScanQueueForTests(): void {
  stopTelegramTopicScans();
}
