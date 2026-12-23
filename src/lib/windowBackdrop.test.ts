// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
const errorMocks = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("../utils/errorLog", () => ({
  captureError: errorMocks.captureError,
}));

import {
  readThemeBackdropColor,
  SET_VIDEO_BACKDROP_COLOR_COMMAND,
  syncWindowBackdropColor,
} from "./windowBackdrop";

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  tauriMocks.invoke.mockResolvedValue(undefined);
  errorMocks.captureError.mockReset();
  document.body.style.removeProperty("--player-bg-solid");
});

afterEach(() => {
  document.body.style.removeProperty("--player-bg-solid");
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("window backdrop theme sync", () => {
  it("reads the computed --player-bg-solid token from the body", () => {
    document.body.style.setProperty("--player-bg-solid", " #121212 ");
    expect(readThemeBackdropColor()).toBe("#121212");
  });

  it("returns null when the token is unset (nothing to push)", () => {
    expect(readThemeBackdropColor()).toBeNull();
    syncWindowBackdropColor();
    expect(tauriMocks.invoke).not.toHaveBeenCalled();
  });

  it("invokes set_video_backdrop_color with the theme color", () => {
    document.body.style.setProperty("--player-bg-solid", "#f3f4f6");
    syncWindowBackdropColor();
    expect(tauriMocks.invoke).toHaveBeenCalledTimes(1);
    expect(tauriMocks.invoke).toHaveBeenCalledWith(
      SET_VIDEO_BACKDROP_COLOR_COMMAND,
      { color: "#f3f4f6" },
    );
  });

  it("invokes again when the theme color changes", () => {
    document.body.style.setProperty("--player-bg-solid", "#f3f4f6");
    syncWindowBackdropColor();
    document.body.style.setProperty("--player-bg-solid", "#121212");
    syncWindowBackdropColor();
    expect(
      (tauriMocks.invoke.mock.calls as unknown as Array<[string, unknown]>)
        .filter((call) => call[0] === SET_VIDEO_BACKDROP_COLOR_COMMAND)
        .map((call) => call[1]),
    ).toEqual([{ color: "#f3f4f6" }, { color: "#121212" }]);
  });

  it("a failed IPC is caught: quiet without Tauri internals, logged with them", async () => {
    document.body.style.setProperty("--player-bg-solid", "#f3f4f6");
    tauriMocks.invoke.mockRejectedValue(new Error("boom"));

    syncWindowBackdropColor();
    await Promise.resolve();
    await Promise.resolve();
    expect(errorMocks.captureError).not.toHaveBeenCalled();

    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
    });
    syncWindowBackdropColor();
    await Promise.resolve();
    await Promise.resolve();
    expect(errorMocks.captureError).toHaveBeenCalledTimes(1);
    expect(errorMocks.captureError.mock.calls[0]?.[0]).toMatchObject({
      level: "warn",
      source: "windowBackdrop",
      kind: "window-backdrop-color-failed",
    });
  });
});
