// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISPLAY_SETTINGS_CHANGED_EVENT,
  isDateColumnVisible,
  isResumePlaybackEnabled,
  setDateColumnVisible,
  setResumePlaybackEnabled,
  subscribeDisplaySettings,
} from "./displaySettings";
import type { DateColumnPosition } from "./displaySettings";
import { captureError } from "./errorLog";

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedCaptureError = vi.mocked(captureError);

const DATE_COLUMN_KEYS: Record<DateColumnPosition, string> = {
  recentFiles: "drplay_show_date_recent_files",
  recentlyAdded: "drplay_show_date_recently_added",
  myDrive: "drplay_show_date_my_drive",
};
const ALL_POSITIONS = Object.keys(DATE_COLUMN_KEYS) as DateColumnPosition[];
const RESUME_KEY = "drplay_resume_from_last_position";

/**
 * Asserts the exact single log entry: safeLocalStorage* produce
 * `<label>-failed:<err.name>`, so the full message is deterministic here (no
 * matcher object, which the lint config treats as an unsafe assignment).
 */
function expectLoggedFailure(message: string): void {
  expect(mockedCaptureError).toHaveBeenCalledTimes(1);
  expect(mockedCaptureError).toHaveBeenCalledWith({
    level: "warn",
    source: "displaySettings",
    message,
  });
}

// Mirrors the metadata-settings contract: missing/blocked key (first launch)
// defaults to ON, only the literal 'true' means ON, anything else means OFF.
describe("isDateColumnVisible", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each(ALL_POSITIONS)(
    "defaults to true for %s when the key is missing (first launch)",
    (position) => {
      expect(isDateColumnVisible(position)).toBe(true);
    },
  );

  it.each(ALL_POSITIONS)(
    "returns true for %s when stored 'true'",
    (position) => {
      localStorage.setItem(DATE_COLUMN_KEYS[position], "true");
      expect(isDateColumnVisible(position)).toBe(true);
    },
  );

  it.each(ALL_POSITIONS)(
    "returns false for %s when stored 'false'",
    (position) => {
      localStorage.setItem(DATE_COLUMN_KEYS[position], "false");
      expect(isDateColumnVisible(position)).toBe(false);
    },
  );

  it("returns false for any corrupt value (e.g. 'yes')", () => {
    localStorage.setItem(DATE_COLUMN_KEYS.recentFiles, "yes");
    expect(isDateColumnVisible("recentFiles")).toBe(false);
  });

  it("falls back to true and logs a warn when getItem throws (SecurityError)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(isDateColumnVisible("recentFiles")).toBe(true);
    expectLoggedFailure("date-column-read-failed:SecurityError");
  });
});

describe("isResumePlaybackEnabled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("defaults to true when the key is missing (first launch)", () => {
    expect(isResumePlaybackEnabled()).toBe(true);
  });

  it("returns true for 'true' and false for 'false'/'yes'", () => {
    localStorage.setItem(RESUME_KEY, "true");
    expect(isResumePlaybackEnabled()).toBe(true);

    localStorage.setItem(RESUME_KEY, "false");
    expect(isResumePlaybackEnabled()).toBe(false);

    localStorage.setItem(RESUME_KEY, "yes");
    expect(isResumePlaybackEnabled()).toBe(false);
  });

  it("falls back to true and logs a warn when getItem throws (SecurityError)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(isResumePlaybackEnabled()).toBe(true);
    expectLoggedFailure("resume-playback-read-failed:SecurityError");
  });
});

describe("setDateColumnVisible / setResumePlaybackEnabled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each(ALL_POSITIONS)(
    "writes the stringified value under the %s key and reads it back",
    (position) => {
      setDateColumnVisible(position, false);
      expect(localStorage.getItem(DATE_COLUMN_KEYS[position])).toBe("false");
      expect(isDateColumnVisible(position)).toBe(false);

      setDateColumnVisible(position, true);
      expect(localStorage.getItem(DATE_COLUMN_KEYS[position])).toBe("true");
      expect(isDateColumnVisible(position)).toBe(true);
    },
  );

  it("writes the resume key and reads it back", () => {
    setResumePlaybackEnabled(false);
    expect(localStorage.getItem(RESUME_KEY)).toBe("false");
    expect(isResumePlaybackEnabled()).toBe(false);

    setResumePlaybackEnabled(true);
    expect(localStorage.getItem(RESUME_KEY)).toBe("true");
    expect(isResumePlaybackEnabled()).toBe(true);
  });

  it("dispatches the same-window change event once per write", () => {
    const listener = vi.fn();
    window.addEventListener(DISPLAY_SETTINGS_CHANGED_EVENT, listener);

    setDateColumnVisible("myDrive", false);
    expect(listener).toHaveBeenCalledTimes(1);

    setResumePlaybackEnabled(false);
    expect(listener).toHaveBeenCalledTimes(2);

    window.removeEventListener(DISPLAY_SETTINGS_CHANGED_EVENT, listener);
  });

  it("still writes (and does not throw) when localStorage.setItem throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(() => {
      setDateColumnVisible("recentFiles", false);
    }).not.toThrow();
    expectLoggedFailure("date-column-write-failed:SecurityError");
  });
});

describe("subscribeDisplaySettings", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("calls the listener on a same-window change event", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDisplaySettings(listener);

    setDateColumnVisible("recentFiles", false);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it.each(ALL_POSITIONS)(
    "calls the listener for a storage event on the %s key",
    (position) => {
      const listener = vi.fn();
      const unsubscribe = subscribeDisplaySettings(listener);

      window.dispatchEvent(
        new StorageEvent("storage", {
          key: DATE_COLUMN_KEYS[position],
          newValue: "false",
        }),
      );

      expect(listener).toHaveBeenCalledTimes(1);
      unsubscribe();
    },
  );

  it("calls the listener for a storage event on the resume key", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDisplaySettings(listener);

    window.dispatchEvent(
      new StorageEvent("storage", { key: RESUME_KEY, newValue: "false" }),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("ignores unrelated keys and a clear() (key null)", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDisplaySettings(listener);

    window.dispatchEvent(
      new StorageEvent("storage", { key: "drplay_language", newValue: "en" }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: null }));

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("detaches both listeners on unsubscribe", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const listener = vi.fn();

    const unsubscribe = subscribeDisplaySettings(listener);
    expect(addSpy).toHaveBeenCalledWith(
      DISPLAY_SETTINGS_CHANGED_EVENT,
      expect.any(Function),
    );
    expect(addSpy).toHaveBeenCalledWith("storage", expect.any(Function));

    unsubscribe();
    expect(removeSpy).toHaveBeenCalledWith(
      DISPLAY_SETTINGS_CHANGED_EVENT,
      expect.any(Function),
    );
    expect(removeSpy).toHaveBeenCalledWith("storage", expect.any(Function));

    // Detached for real: no late callback reaches the listener.
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: DATE_COLUMN_KEYS.recentFiles,
        newValue: "true",
      }),
    );
    window.dispatchEvent(new Event(DISPLAY_SETTINGS_CHANGED_EVENT));
    expect(listener).not.toHaveBeenCalled();
  });
});
