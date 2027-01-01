// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SEARCH_SOURCES,
  SEARCH_SOURCES_CHANGED_EVENT,
  SEARCH_SOURCES_KEY,
  SEARCH_SOURCES_VERSION,
  isRootAllowedBySearchSources,
  readSearchSources,
  searchSourceForRootSource,
  subscribeSearchSources,
  writeSearchSources,
} from "./searchSources";
import { captureError } from "./errorLog";

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedCaptureError = vi.mocked(captureError);

function stored(web: boolean, drive: boolean, telegram: boolean): string {
  return JSON.stringify({
    version: SEARCH_SOURCES_VERSION,
    web,
    drive,
    telegram,
  });
}

describe("search sources persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("returns the default model when the key is missing", () => {
    expect(readSearchSources()).toEqual({
      web: true,
      drive: false,
      telegram: false,
    });
    expect(DEFAULT_SEARCH_SOURCES).toEqual({
      web: true,
      drive: false,
      telegram: false,
    });
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("writes versioned JSON and reads it back", () => {
    writeSearchSources({ web: false, drive: true, telegram: true });
    expect(JSON.parse(localStorage.getItem(SEARCH_SOURCES_KEY) ?? "")).toEqual({
      version: 1,
      web: false,
      drive: true,
      telegram: true,
    });
    expect(readSearchSources()).toEqual({
      web: false,
      drive: true,
      telegram: true,
    });
  });

  it("returns defaults for corrupt JSON and logs the parse failure", () => {
    localStorage.setItem(SEARCH_SOURCES_KEY, "{not json");
    expect(readSearchSources()).toEqual(DEFAULT_SEARCH_SOURCES);
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "searchSources",
      message: "search-sources-parse-failed:SyntaxError",
    });
  });

  it.each([
    ["array", "[]"],
    ["wrong version", stored(true, false, false).replace("1", "2")],
    [
      "non-boolean web",
      '{"version":1,"web":"yes","drive":false,"telegram":false}',
    ],
    ["missing telegram", '{"version":1,"web":true,"drive":false}'],
  ])("returns defaults for an invalid shape (%s)", (_label, raw) => {
    localStorage.setItem(SEARCH_SOURCES_KEY, raw);
    expect(readSearchSources()).toEqual(DEFAULT_SEARCH_SOURCES);
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "searchSources",
      message: "search-sources-parse-failed:invalid-shape",
    });
  });

  it("logs and falls back to defaults when storage getItem throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(readSearchSources()).toEqual(DEFAULT_SEARCH_SOURCES);
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "searchSources",
      message: "search-sources-read-failed:SecurityError",
    });
  });

  it("logs and does not throw when storage setItem throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => {
      writeSearchSources({ web: false, drive: true, telegram: false });
    }).not.toThrow();
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "searchSources",
      message: "search-sources-write-failed:SecurityError",
    });
  });

  it("dispatches the same-window change event once per write", () => {
    const listener = vi.fn();
    window.addEventListener(SEARCH_SOURCES_CHANGED_EVENT, listener);
    try {
      writeSearchSources({ web: false, drive: false, telegram: false });
      writeSearchSources({ web: true, drive: false, telegram: false });
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(SEARCH_SOURCES_CHANGED_EVENT, listener);
    }
  });

  it("subscribe follows same-window writes, own storage events, and detaches cleanly", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSearchSources(listener);

    writeSearchSources({ web: false, drive: true, telegram: false });
    expect(listener).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: SEARCH_SOURCES_KEY,
        newValue: stored(true, false, true),
      }),
    );
    expect(listener).toHaveBeenCalledTimes(2);

    window.dispatchEvent(
      new StorageEvent("storage", { key: "drplay_language", newValue: "vi" }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    writeSearchSources({ web: true, drive: true, telegram: true });
    window.dispatchEvent(
      new StorageEvent("storage", { key: SEARCH_SOURCES_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("search sources root mapping", () => {
  it("maps shared roots to Drive and all web roots to Web", () => {
    expect(searchSourceForRootSource("google")).toBe("drive");
    expect(searchSourceForRootSource("shared")).toBe("drive");
    expect(searchSourceForRootSource("telegram")).toBe("telegram");
    expect(searchSourceForRootSource("hhpanda")).toBe("web");
    expect(searchSourceForRootSource("sieutamphim")).toBe("web");
    expect(searchSourceForRootSource("source3")).toBe("web");
    expect(searchSourceForRootSource("sports")).toBe("web");
  });

  it("allows only the matching enabled source", () => {
    const driveOnly = { web: false, drive: true, telegram: false };
    expect(isRootAllowedBySearchSources("google", driveOnly)).toBe(true);
    expect(isRootAllowedBySearchSources("shared", driveOnly)).toBe(true);
    expect(isRootAllowedBySearchSources("telegram", driveOnly)).toBe(false);
    expect(isRootAllowedBySearchSources("hhpanda", driveOnly)).toBe(false);

    const telegramOnly = { web: false, drive: false, telegram: true };
    expect(isRootAllowedBySearchSources("telegram", telegramOnly)).toBe(true);
    expect(isRootAllowedBySearchSources("google", telegramOnly)).toBe(false);

    const webOnly = { web: true, drive: false, telegram: false };
    expect(isRootAllowedBySearchSources("hhpanda", webOnly)).toBe(true);
    expect(isRootAllowedBySearchSources("google", webOnly)).toBe(false);
  });
});
