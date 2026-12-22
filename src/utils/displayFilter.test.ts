// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISPLAY_FILTER_CHANGED_EVENT,
  DISPLAY_FILTER_KEY,
  DISPLAY_FILTER_VERSION,
  readDisplayFilterQuery,
  subscribeDisplayFilter,
  writeDisplayFilterQuery,
} from "./displayFilter";
import { captureError } from "./errorLog";

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedCaptureError = vi.mocked(captureError);

function stored(query: string): string {
  return JSON.stringify({ version: DISPLAY_FILTER_VERSION, query });
}

describe("display filter persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("returns an empty query when the key is missing", () => {
    expect(readDisplayFilterQuery()).toBe("");
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("writes versioned JSON and reads it back", () => {
    writeDisplayFilterQuery("type:flac size:>10mb");
    expect(JSON.parse(localStorage.getItem(DISPLAY_FILTER_KEY) ?? "")).toEqual({
      version: 1,
      query: "type:flac size:>10mb",
    });
    expect(readDisplayFilterQuery()).toBe("type:flac size:>10mb");
  });

  it("returns an empty query for corrupt JSON and logs the parse failure", () => {
    localStorage.setItem(DISPLAY_FILTER_KEY, "{not json");
    expect(readDisplayFilterQuery()).toBe("");
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "displayFilter",
      message: "display-filter-parse-failed:SyntaxError",
    });
  });

  it.each([
    ["array", "[]"],
    ["wrong version", JSON.stringify({ version: 2, query: "type:flac" })],
    ["non-string query", JSON.stringify({ version: 1, query: 5 })],
    ["missing query", JSON.stringify({ version: 1 })],
  ])("returns an empty query for an invalid shape (%s)", (_label, raw) => {
    localStorage.setItem(DISPLAY_FILTER_KEY, raw);
    expect(readDisplayFilterQuery()).toBe("");
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "displayFilter",
      message: "display-filter-parse-failed:invalid-shape",
    });
  });

  it("logs and falls back to empty when storage getItem throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(readDisplayFilterQuery()).toBe("");
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "displayFilter",
      message: "display-filter-read-failed:SecurityError",
    });
  });

  it("logs and does not throw when storage setItem throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => {
      writeDisplayFilterQuery("type:flac");
    }).not.toThrow();
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "displayFilter",
      message: "display-filter-write-failed:SecurityError",
    });
  });

  it("dispatches the same-window change event once per write", () => {
    const listener = vi.fn();
    window.addEventListener(DISPLAY_FILTER_CHANGED_EVENT, listener);
    try {
      writeDisplayFilterQuery("type:flac");
      writeDisplayFilterQuery("");
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(DISPLAY_FILTER_CHANGED_EVENT, listener);
    }
  });

  it("subscribe follows same-window writes, own storage events, and detaches cleanly", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDisplayFilter(listener);

    writeDisplayFilterQuery(stored("type:flac"));
    expect(listener).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: DISPLAY_FILTER_KEY,
        newValue: stored("artist:abc"),
      }),
    );
    expect(listener).toHaveBeenCalledTimes(2);

    window.dispatchEvent(
      new StorageEvent("storage", { key: "drplay_language", newValue: "vi" }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    writeDisplayFilterQuery("type:mp3");
    window.dispatchEvent(
      new StorageEvent("storage", { key: DISPLAY_FILTER_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
