import { useCallback, useEffect, useState } from "react";
import { useDriveStore } from "../store/driveStore";
import { useActiveAccountId } from "../utils/activeAccount";
import { rootSource } from "../utils/rootFolders";
import { captureError } from "../utils/errorLog";
import { normalizeTelegramError } from "../utils/telegram";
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

function runKey(accountId: string, peerId: string): string {
  return `${accountId}\u0000${peerId}`;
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
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    key: string;
    snapshot: ScanSnapshot;
  } | null>(null);
  const key = peerId === null ? null : runKey(accountId, peerId);

  useEffect(() => {
    if (peerId === null || key === null) return;
    const unsubscribe = subscribeTelegramScan(accountId, peerId, (snapshot) => {
      setState({ key, snapshot });
    });
    return unsubscribe;
  }, [accountId, peerId, key, attempt]);

  const retry = useCallback(() => {
    setAttempt((value) => value + 1);
  }, [setAttempt]);

  if (!isTelegramRoot) {
    return {
      isTelegramRoot: false,
      peerId: null,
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
      phase: null,
      indexedCount: 0,
      mode: undefined,
      waitSeconds: undefined,
      errorCode: undefined,
      retry,
    };
  }

  const snapshot = state !== null && state.key === key ? state.snapshot : null;
  const progress = snapshot?.progress ?? null;
  const errorCode = snapshot?.errorCode ?? progress?.errorCode ?? undefined;
  const phase: TelegramScanProgress["phase"] | null =
    errorCode !== undefined
      ? "error"
      : (progress?.phase ?? (snapshot?.running !== false ? "scanning" : null));

  return {
    isTelegramRoot: true,
    peerId,
    phase,
    indexedCount: progress?.indexedCount ?? 0,
    mode: progress?.mode,
    waitSeconds: progress?.waitSeconds,
    errorCode,
    retry,
  };
}
