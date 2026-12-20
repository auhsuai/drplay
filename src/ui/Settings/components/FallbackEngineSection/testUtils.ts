import { vi } from "vitest";
import type { ThemeType } from "../../../../hooks/useTheme";

export const STATUS_COMMAND = "get_mpv_fallback_status";
export const INSTALL_COMMAND = "install_mpv_fallback";
// Mirrors of the exported constants (importing them would be circular for the
// mock assertions, and a rename must fail these tests loudly).
export const PROGRESS_EVENT = "mpv-fallback-progress";
export const CHANGED_EVENT = "mpv-fallback-changed";

export const PINNED = "2026-10-18-fffe7a23a8";

export function notInstalled() {
  return { stage: "notInstalled", engine: "libmpv", pinnedVersion: PINNED };
}

export function installed(overrides: Record<string, unknown> = {}) {
  return {
    stage: "installed",
    version: "0.40.0.0",
    path: "C:\\data\\engines\\mpv\\v\\mpv.exe",
    size: 121_946_112,
    engine: "legacy",
    sidecarPath: "C:\\data\\engines\\mpv\\v\\mpv.exe",
    pinnedVersion: PINNED,
    ...overrides,
  };
}

export const baseProps = {
  theme: "dark" as ThemeType,
  setTheme: vi.fn(),
  minimizeToTray: false,
  setMinimizeToTray: vi.fn(),
  setShowFolderSelection: vi.fn(),
  setShowTrashScreen: vi.fn(),
  configSync: null,
  onRetryConfigSync: vi.fn<() => Promise<void>>(),
};

/**
 * The backend's rejection contract IS a string ("<code>: <text>"), not an
 * Error. This helper is the single place the test deliberately rejects with a
 * non-Error value, so the rule stays enabled everywhere else.
 */
export function rejectWire(value: string): Promise<never> {
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  return Promise.reject(value);
}
