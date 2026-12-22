// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  teardownPipForReload: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  ensureVideoHostAcquired: vi.fn(() => Promise.resolve(1)),
  hydrateOverrides: vi.fn(),
  invoke: vi.fn(() => Promise.resolve(undefined)),
  captureError: vi.fn(),
}));

vi.mock("../lib/pipWindow", () => ({
  teardownPipForReload: mocks.teardownPipForReload,
}));
vi.mock("../lib/videoHost", () => ({
  ensureVideoHostAcquired: mocks.ensureVideoHostAcquired,
}));
vi.mock("../player/commands/shortcuts/activeOverrides", () => ({
  hydrateOverrides: mocks.hydrateOverrides,
}));
vi.mock("../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  isTauri: () => false,
}));

import { useAppLifecycle } from "./useAppLifecycle";

function renderLifecycle() {
  return renderHook(() => {
    useAppLifecycle({
      setAppRootFolderRef: { current: vi.fn() },
      setAppRootFolder: vi.fn(),
      minimizeToTray: false,
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.teardownPipForReload.mockReset().mockResolvedValue(undefined);
  mocks.ensureVideoHostAcquired.mockReset().mockResolvedValue(1);
});

afterEach(cleanup);

describe("App boot PiP/surface reconcile", () => {
  it("calls teardownPipForReload once on mount before acquiring the video host", async () => {
    renderLifecycle();
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.teardownPipForReload).toHaveBeenCalledTimes(1);
    expect(mocks.ensureVideoHostAcquired).toHaveBeenCalledTimes(1);
    const teardownOrder =
      mocks.teardownPipForReload.mock.invocationCallOrder[0];
    const hostOrder = mocks.ensureVideoHostAcquired.mock.invocationCallOrder[0];
    if (teardownOrder === undefined || hostOrder === undefined) {
      throw new Error("expected both boot calls to have an invocation order");
    }
    expect(teardownOrder).toBeLessThan(hostOrder);
  });

  it("logs a rejected PiP reconcile and still acquires the video host", async () => {
    mocks.teardownPipForReload.mockRejectedValueOnce(new Error("ipc down"));
    renderLifecycle();
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "App",
        kind: "pip-boot-reconcile-failed",
      }),
    );
    expect(mocks.ensureVideoHostAcquired).toHaveBeenCalledTimes(1);
  });
});
