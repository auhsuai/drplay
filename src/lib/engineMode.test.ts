import { beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));

const errorLogMock = vi.hoisted(() => ({
  captureError: vi.fn(() => Promise.resolve()),
}));
vi.mock("../utils/errorLog", () => errorLogMock);

import { isLegacyPlayerEngine } from "./engineMode";

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  errorLogMock.captureError.mockClear();
});

describe("isLegacyPlayerEngine", () => {
  it("returns true only when the backend reports the legacy engine", async () => {
    tauriMocks.invoke.mockResolvedValue({
      stage: "notInstalled",
      engine: "legacy",
      pinnedVersion: "test",
    });
    await expect(isLegacyPlayerEngine()).resolves.toBe(true);
    expect(tauriMocks.invoke).toHaveBeenCalledWith("get_mpv_fallback_status");
  });

  it("returns false for libmpv and unavailable", async () => {
    tauriMocks.invoke.mockResolvedValueOnce({
      stage: "notInstalled",
      engine: "libmpv",
      pinnedVersion: "test",
    });
    await expect(isLegacyPlayerEngine()).resolves.toBe(false);
    tauriMocks.invoke.mockResolvedValueOnce({
      stage: "notInstalled",
      engine: "unavailable",
      pinnedVersion: "test",
    });
    await expect(isLegacyPlayerEngine()).resolves.toBe(false);
  });

  it("logs and falls back to false when the status read fails or is malformed", async () => {
    tauriMocks.invoke.mockRejectedValueOnce(new Error("ipc down"));
    await expect(isLegacyPlayerEngine()).resolves.toBe(false);

    tauriMocks.invoke.mockResolvedValueOnce(undefined);
    await expect(isLegacyPlayerEngine()).resolves.toBe(false);

    expect(errorLogMock.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("ipc down") as unknown as string,
      }),
    );
    expect(errorLogMock.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("malformed") as unknown as string,
      }),
    );
  });
});
