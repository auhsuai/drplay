import { act, renderHook } from "@testing-library/react";
import { vi } from "vitest";
import { useAuthStore } from "../store/authStore";
import { SYNC_ENABLED_KEY, SYNC_MODE_KEY } from "../utils/sync/syncSettings";
import { useAccountSync } from "./useAccountSync";
import { useAccountSyncState } from "./useAccountSyncState";

export interface CapturedError {
  level?: string;
  source: string;
  message: string;
}

const { runSyncCycleMock, deleteAllDocsMock, captureErrorMock } = vi.hoisted(
  () => ({
    runSyncCycleMock: vi.fn(),
    deleteAllDocsMock: vi.fn(),
    captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
      async () => {},
    ),
  }),
);

export { runSyncCycleMock, deleteAllDocsMock, captureErrorMock };

vi.mock("../utils/sync/engine", () => ({ runSyncCycle: runSyncCycleMock }));

vi.mock("../utils/sync/syncClient", () => ({
  isSyncWorkerConfigured: () => true,
  deleteAllDocs: deleteAllDocsMock,
}));

vi.mock("../utils/errorLog", () => ({ captureError: captureErrorMock }));

export const OUTCOME = {
  status: "ok",
  parts: {
    settings: "unchanged",
    history: "unchanged",
    collections: "unchanged",
  },
} as const;

/**
 * Fake timers WITHOUT the full set: React's scheduler must keep flushing on the
 * real event loop (same reason as `useSkipSegmentsSync.test.ts`). `Date` IS
 * faked, because the history throttle measures elapsed time with `Date.now()`
 * and a real clock would make "advance 30s" a lie.
 */
export const FAKE_TIMERS_TO_FAKE = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
] as const;

let unmountHook: (() => void) | undefined;

export function resetUnmountHook(): void {
  unmountHook?.();
  unmountHook = undefined;
}

/**
 * Mount the pair the real app mounts: the app shell schedules (`useAccountSync`)
 * and a reader (the Settings panel) exposes the state and the buttons. The hook
 * returns nothing now, so every "button" assertion goes through the reader — the
 * same path a click in Settings takes.
 */
export function mountSync(accessToken: string | null) {
  useAuthStore.setState({ accessToken });
  const hook = renderHook(() => {
    useAccountSync(accessToken);
    return useAccountSyncState();
  });
  unmountHook = hook.unmount;
  return hook;
}

/** Pump the microtask queue so a resolved cycle (and its state write) lands. */
export async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

export function enableSync(mode: "auto" | "manual" = "auto"): void {
  localStorage.setItem(SYNC_ENABLED_KEY, "true");
  localStorage.setItem(SYNC_MODE_KEY, mode);
}

export function cycleCount(): number {
  return runSyncCycleMock.mock.calls.length;
}

export function lastCycleOptions(): Record<string, unknown> {
  const calls = runSyncCycleMock.mock.calls;
  const call = calls[calls.length - 1];
  if (call === undefined) throw new Error("expected at least one cycle");
  return call[0] as Record<string, unknown>;
}
