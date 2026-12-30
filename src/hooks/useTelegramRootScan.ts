import { useCallback, useEffect, useState } from "react";
import { useDriveStore } from "../store/driveStore";
import { useActiveAccountId } from "../utils/activeAccount";
import { rootSource } from "../utils/rootFolders";
import { captureError } from "../utils/errorLog";
import {
  fetchTelegramManifestPage,
  isTauriRuntime,
  listTelegramChats,
  listTelegramForumTopics,
  normalizeTelegramError,
} from "../utils/telegram";
import { saveTelegramTopics } from "../utils/telegramIndex";
import {
  parseTelegramTopicFolderId,
  telegramRootId,
} from "../utils/telegramTrackMapping";
import {
  prioritizeTelegramTopicScan,
  subscribeTelegramTopicScan,
  type TopicScanSnapshot,
} from "../utils/telegramTopicScanQueue";
import {
  scanTelegramChannel,
  type TelegramScanProgress,
} from "../utils/telegramScanner";

const SOURCE = "useTelegramRootScan";

interface ScanSnapshot {
  progress: TelegramScanProgress | null;
  running: boolean;
  errorCode: string | null;
}

interface ScanRun {
  key: string;
  accountId: string;
  peerId: string;
  controller: AbortController;
  listeners: Set<(snapshot: ScanSnapshot) => void>;
  snapshot: ScanSnapshot;
  finished: boolean;
}

// One in-flight scan per account+peer, shared by every mounted subscriber.
// React StrictMode mounts, cleans up and mounts again in the same task; the
// deferred abort lets the second subscribe cancel the abort instead of
// starting a duplicate scan.
const runs = new Map<string, ScanRun>();

// Dedupe forum topic refreshes across StrictMode double-effects.
const topicRefreshFlights = new Map<string, Promise<void>>();

function runKey(accountId: string, peerId: string): string {
  return `${accountId}\u0000${peerId}`;
}

function refreshForumTopics(accountId: string, peerId: string): Promise<void> {
  const key = runKey(accountId, peerId);
  const existing = topicRefreshFlights.get(key);
  if (existing !== undefined) return existing;
  const flight = (async () => {
    const topics = await listTelegramForumTopics(peerId);
    await saveTelegramTopics(accountId, peerId, topics);
  })().finally(() => {
    if (topicRefreshFlights.get(key) === flight) {
      topicRefreshFlights.delete(key);
    }
  });
  topicRefreshFlights.set(key, flight);
  return flight;
}

function notify(run: ScanRun): void {
  for (const listener of run.listeners) {
    listener(run.snapshot);
  }
}

function updateSnapshot(run: ScanRun, next: ScanSnapshot): void {
  run.snapshot = next;
  notify(run);
}

async function startRun(run: ScanRun): Promise<void> {
  try {
    await scanTelegramChannel({
      accountId: run.accountId,
      peerId: run.peerId,
      signal: run.controller.signal,
      fetchManifestPage: fetchTelegramManifestPage,
      onProgress: (progress) => {
        if (run.finished) return;
        const failed = progress.phase === "error";
        updateSnapshot(run, {
          progress,
          running: !failed && progress.phase !== "done",
          errorCode: failed
            ? (progress.errorCode ?? null)
            : run.snapshot.errorCode,
        });
      },
    });
    if (run.finished) return;
    if (run.snapshot.running) {
      const progress = run.snapshot.progress;
      updateSnapshot(run, {
        progress: progress === null ? null : { ...progress, phase: "done" },
        running: false,
        errorCode: null,
      });
    }
  } catch (err: unknown) {
    if (run.finished) return;
    const normalized = normalizeTelegramError(err);
    const progress = run.snapshot.progress;
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `scan-failed: ${normalized.code}`,
    });
    updateSnapshot(run, {
      progress:
        progress === null
          ? {
              peerId: run.peerId,
              phase: "error",
              indexedCount: 0,
              errorCode: normalized.code,
              mode: "initial",
            }
          : { ...progress, phase: "error", errorCode: normalized.code },
      running: false,
      errorCode: normalized.code,
    });
  } finally {
    run.finished = true;
    if (runs.get(run.key) === run) runs.delete(run.key);
  }
}

function getOrCreateRun(accountId: string, peerId: string): ScanRun {
  const key = runKey(accountId, peerId);
  const existing = runs.get(key);
  if (existing !== undefined && !existing.finished) return existing;
  const run: ScanRun = {
    key,
    accountId,
    peerId,
    controller: new AbortController(),
    listeners: new Set(),
    snapshot: { progress: null, running: true, errorCode: null },
    finished: false,
  };
  runs.set(key, run);
  void startRun(run);
  return run;
}

function subscribeTelegramScan(
  accountId: string,
  peerId: string,
  listener: (snapshot: ScanSnapshot) => void,
): () => void {
  const run = getOrCreateRun(accountId, peerId);
  run.listeners.add(listener);
  listener(run.snapshot);
  return () => {
    run.listeners.delete(listener);
    if (run.listeners.size === 0 && !run.finished) {
      queueMicrotask(() => {
        if (run.listeners.size === 0 && !run.finished) {
          run.finished = true;
          if (runs.get(run.key) === run) runs.delete(run.key);
          run.controller.abort();
        }
      });
    }
  };
}

export interface TelegramRootScanState {
  isTelegramRoot: boolean;
  peerId: string | null;
  /** Forum topic id when browsing/scanning a topic folder; else null. */
  topicId: number | null;
  phase: TelegramScanProgress["phase"] | null;
  indexedCount: number;
  mode: TelegramScanProgress["mode"] | undefined;
  waitSeconds: number | undefined;
  errorCode: string | undefined;
  retry: () => void;
}

export function useTelegramRootScan(
  currentFolderId: string,
): TelegramRootScanState {
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const accountId = useActiveAccountId();
  const root = rootFolders.find((entry) => entry.id === currentFolderId);
  const isTelegramRoot = root !== undefined && rootSource(root) === "telegram";
  const peerId =
    isTelegramRoot &&
    typeof root.telegramPeerId === "string" &&
    root.telegramPeerId.length > 0
      ? root.telegramPeerId
      : null;
  const isForumRoot = isTelegramRoot && root.telegramForum === true;
  const needsLegacyForumDetection =
    isTelegramRoot &&
    root.telegramForum === undefined &&
    typeof root.telegramPeerId === "string" &&
    root.telegramPeerId.length > 0;
  const legacyRootId = needsLegacyForumDetection ? root.id : null;

  const topicRef = parseTelegramTopicFolderId(currentFolderId);
  const topicRoot =
    topicRef === null
      ? undefined
      : rootFolders.find(
          (entry) =>
            rootSource(entry) === "telegram" &&
            (entry.telegramPeerId === topicRef.peerId ||
              entry.id === telegramRootId(topicRef.peerId)),
        );
  const isTelegramTopic = topicRef !== null && topicRoot !== undefined;
  const topicPeerId = isTelegramTopic ? topicRef.peerId : null;
  const topicId = isTelegramTopic ? topicRef.topicId : null;

  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    key: string;
    snapshot: ScanSnapshot;
  } | null>(null);
  const [topicState, setTopicState] = useState<{
    key: string;
    snapshot: TopicScanSnapshot;
  } | null>(null);
  const [forumRefresh, setForumRefresh] = useState<{
    key: string;
    phase: "done" | "error";
    errorCode?: string;
  } | null>(null);

  const flatKey =
    isTelegramRoot && !isForumRoot && peerId !== null
      ? runKey(accountId, peerId)
      : null;
  const topicScanKey =
    topicPeerId !== null && topicId !== null
      ? `${accountId}\u0000${topicPeerId}\u0000${String(topicId)}`
      : null;
  const forumRefreshKey =
    isForumRoot && peerId !== null ? runKey(accountId, peerId) : null;

  useEffect(() => {
    if (flatKey === null || peerId === null) return;
    const unsubscribe = subscribeTelegramScan(accountId, peerId, (snapshot) => {
      setState({ key: flatKey, snapshot });
    });
    return unsubscribe;
  }, [accountId, peerId, flatKey, attempt]);

  useEffect(() => {
    if (topicScanKey === null || topicPeerId === null || topicId === null) {
      return;
    }
    prioritizeTelegramTopicScan(accountId, topicPeerId, topicId);
    const unsubscribe = subscribeTelegramTopicScan(
      accountId,
      topicPeerId,
      topicId,
      (snapshot) => {
        setTopicState({ key: topicScanKey, snapshot });
      },
    );
    return unsubscribe;
  }, [accountId, topicPeerId, topicId, topicScanKey, attempt]);

  useEffect(() => {
    if (
      !needsLegacyForumDetection ||
      legacyRootId === null ||
      peerId === null ||
      !isTauriRuntime()
    ) {
      return;
    }
    let alive = true;
    void listTelegramChats()
      .then((chats) => {
        if (!alive) return;
        const chat = chats.find((entry) => entry.peerId === peerId);
        if (chat?.forum !== true) return;
        const state = useDriveStore.getState();
        if (!state.rootFolders.some((entry) => entry.id === legacyRootId)) {
          return;
        }
        state.setRootFolders(
          state.rootFolders.map((entry) =>
            entry.id === legacyRootId
              ? { ...entry, telegramForum: true }
              : entry,
          ),
        );
      })
      .catch((err: unknown) => {
        if (!alive) return;
        const normalized = normalizeTelegramError(err);
        void captureError({
          level: "warn",
          source: SOURCE,
          message: `legacy-forum-detect-failed: ${normalized.code}`,
        });
      });
    return () => {
      alive = false;
    };
  }, [needsLegacyForumDetection, legacyRootId, peerId]);

  useEffect(() => {
    if (forumRefreshKey === null || peerId === null) return;
    let alive = true;
    void refreshForumTopics(accountId, peerId)
      .then(() => {
        if (!alive) return;
        setForumRefresh({ key: forumRefreshKey, phase: "done" });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        const normalized = normalizeTelegramError(err);
        void captureError({
          level: "warn",
          source: SOURCE,
          message: `topics-refresh-failed: ${normalized.code}`,
        });
        setForumRefresh({
          key: forumRefreshKey,
          phase: "error",
          errorCode: normalized.code,
        });
      });
    return () => {
      alive = false;
    };
  }, [accountId, peerId, forumRefreshKey, attempt]);

  const retry = useCallback(() => {
    setAttempt((value) => value + 1);
  }, [setAttempt]);

  if (isTelegramTopic && topicPeerId !== null && topicId !== null) {
    const snapshot =
      topicState !== null && topicState.key === topicScanKey
        ? topicState.snapshot
        : null;
    const progress = snapshot?.progress ?? null;
    const errorCode = snapshot?.errorCode ?? progress?.errorCode ?? undefined;
    const phase: TelegramScanProgress["phase"] | null =
      errorCode !== undefined
        ? "error"
        : (progress?.phase ??
          (snapshot?.running !== false ? "scanning" : null));
    return {
      isTelegramRoot: true,
      peerId: topicPeerId,
      topicId,
      phase,
      indexedCount: progress?.indexedCount ?? 0,
      mode: progress?.mode,
      waitSeconds: progress?.waitSeconds,
      errorCode,
      retry,
    };
  }

  if (isForumRoot) {
    const refresh =
      forumRefresh !== null && forumRefresh.key === forumRefreshKey
        ? forumRefresh
        : null;
    return {
      isTelegramRoot: true,
      peerId,
      topicId: null,
      phase: refresh === null ? null : refresh.phase,
      indexedCount: 0,
      mode: undefined,
      waitSeconds: undefined,
      errorCode: refresh?.phase === "error" ? refresh.errorCode : undefined,
      retry,
    };
  }

  if (!isTelegramRoot) {
    return {
      isTelegramRoot: false,
      peerId: null,
      topicId: null,
      phase: null,
      indexedCount: 0,
      mode: undefined,
      waitSeconds: undefined,
      errorCode: undefined,
      retry,
    };
  }
  if (peerId === null) {
    return {
      isTelegramRoot: true,
      peerId: null,
      topicId: null,
      phase: null,
      indexedCount: 0,
      mode: undefined,
      waitSeconds: undefined,
      errorCode: undefined,
      retry,
    };
  }

  const snapshot =
    state !== null && state.key === flatKey ? state.snapshot : null;
  const progress = snapshot?.progress ?? null;
  const errorCode = snapshot?.errorCode ?? progress?.errorCode ?? undefined;
  const phase: TelegramScanProgress["phase"] | null =
    errorCode !== undefined
      ? "error"
      : (progress?.phase ?? (snapshot?.running !== false ? "scanning" : null));

  return {
    isTelegramRoot: true,
    peerId,
    topicId: null,
    phase,
    indexedCount: progress?.indexedCount ?? 0,
    mode: progress?.mode,
    waitSeconds: progress?.waitSeconds,
    errorCode,
    retry,
  };
}
