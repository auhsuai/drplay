// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isMetadataFetchEnabled,
  setMetadataFetchEnabled,
  subscribeMetadataFetchEnabled,
} from "./settings";
import { captureError } from "../errorLog";

vi.mock("../errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedCaptureError = vi.mocked(captureError);

const KEY = "drplay_metadata_fetch_enabled";

// Mirrors the loadMinimizeToTrayState contract (appUiState.ts): the read goes
// through the storageKeys SSOT helper so a blocked storage is LOGGED while the
// value contract (missing/blocked -> true, strict 'true' -> true, else false)
// stays 100%.
describe("isMetadataFetchEnabled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("defaults to true when the key is missing (first launch)", () => {
    expect(isMetadataFetchEnabled()).toBe(true);
  });

  it("returns true when the stored value is exactly 'true'", () => {
    localStorage.setItem(KEY, "true");
    expect(isMetadataFetchEnabled()).toBe(true);
  });

  it("returns false when the stored value is 'false'", () => {
    localStorage.setItem(KEY, "false");
    expect(isMetadataFetchEnabled()).toBe(false);
  });

  it("returns false for any corrupt value (e.g. 'yes')", () => {
    localStorage.setItem(KEY, "yes");
    expect(isMetadataFetchEnabled()).toBe(false);
  });

  it("falls back to true and logs a warn when localStorage.getItem throws (SecurityError)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(isMetadataFetchEnabled()).toBe(true);
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "metadataSettings",
      message: "metadata-fetch-read-failed:SecurityError",
    });
  });
});

describe("setMetadataFetchEnabled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("writes the stringified value under the metadata fetch key", () => {
    setMetadataFetchEnabled(false);
    expect(localStorage.getItem(KEY)).toBe("false");

    setMetadataFetchEnabled(true);
    expect(localStorage.getItem(KEY)).toBe("true");
  });
});

// C18: the toggle is read from localStorage at fetch time, so a change made in
// ANOTHER window/tab must reach this one — the `storage` event is that signal.
describe("subscribeMetadataFetchEnabled", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("calls the listener when the metadata fetch key changes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMetadataFetchEnabled(listener);

    window.dispatchEvent(
      new StorageEvent("storage", { key: KEY, newValue: "false" }),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("ignores unrelated keys and a clear() (key null)", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMetadataFetchEnabled(listener);

    window.dispatchEvent(
      new StorageEvent("storage", { key: "drplay_language", newValue: "en" }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: null }));

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("unsubscribes: the listener is detached from window", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const listener = vi.fn();

    const unsubscribe = subscribeMetadataFetchEnabled(listener);
    expect(addSpy).toHaveBeenCalledWith("storage", expect.any(Function));

    unsubscribe();
    expect(removeSpy).toHaveBeenCalledWith("storage", expect.any(Function));

    // Detached for real: no late callback reaches the listener.
    window.dispatchEvent(
      new StorageEvent("storage", { key: KEY, newValue: "true" }),
    );
    expect(listener).not.toHaveBeenCalled();
  });
});
