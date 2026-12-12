// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISPLAY_SETTINGS_CHANGED_EVENT,
  isResumePlaybackEnabled,
  isWatchBarLocationVisible,
  isWatchBarMediaVisible,
  setResumePlaybackEnabled,
  setWatchBarLocationVisible,
  setWatchBarMediaVisible,
  subscribeDisplaySettings,
} from "./displaySettings";
import type { WatchBarLocation, WatchBarMedia } from "./displaySettings";
import { captureError } from "./errorLog";

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedCaptureError = vi.mocked(captureError);

const MEDIA_KEYS: Record<WatchBarMedia, string> = {
  audio: "drplay_watch_bar_audio",
  video: "drplay_watch_bar_video",
};
const LOCATION_KEYS: Record<WatchBarLocation, string> = {
  recentFiles: "drplay_watch_bar_recent_files",
  recentlyAdded: "drplay_watch_bar_recently_added",
  myDrive: "drplay_watch_bar_my_drive",
  liked: "drplay_watch_bar_liked",
};
const ALL_MEDIA = Object.keys(MEDIA_KEYS) as WatchBarMedia[];
const ALL_LOCATIONS = Object.keys(LOCATION_KEYS) as WatchBarLocation[];
const ALL_KEYS: readonly string[] = [
  ...Object.values(MEDIA_KEYS),
  ...Object.values(LOCATION_KEYS),
];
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
describe("watch bar readers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each(ALL_MEDIA)(
    "defaults the %s media watch bar to true when the key is missing (first launch)",
    (media) => {
      expect(isWatchBarMediaVisible(media)).toBe(true);
    },
  );

  it.each(ALL_LOCATIONS)(
    "defaults the %s location watch bar to true when the key is missing (first launch)",
    (location) => {
      expect(isWatchBarLocationVisible(location)).toBe(true);
    },
  );

  it.each(ALL_MEDIA)(
    "returns true for %s media when stored 'true'",
    (media) => {
      localStorage.setItem(MEDIA_KEYS[media], "true");
      expect(isWatchBarMediaVisible(media)).toBe(true);
    },
  );

  it.each(ALL_MEDIA)(
    "returns false for %s media when stored 'false'",
    (media) => {
      localStorage.setItem(MEDIA_KEYS[media], "false");
      expect(isWatchBarMediaVisible(media)).toBe(false);
    },
  );

  it.each(ALL_LOCATIONS)(
    "returns true for %s location when stored 'true'",
    (location) => {
      localStorage.setItem(LOCATION_KEYS[location], "true");
      expect(isWatchBarLocationVisible(location)).toBe(true);
    },
  );

  it.each(ALL_LOCATIONS)(
    "returns false for %s location when stored 'false'",
    (location) => {
      localStorage.setItem(LOCATION_KEYS[location], "false");
      expect(isWatchBarLocationVisible(location)).toBe(false);
    },
  );

  it.each(ALL_MEDIA)(
    "returns false for %s media on any corrupt value (e.g. 'yes')",
    (media) => {
      localStorage.setItem(MEDIA_KEYS[media], "yes");
      expect(isWatchBarMediaVisible(media)).toBe(false);
    },
  );

  it.each(ALL_LOCATIONS)(
    "returns false for %s location on any corrupt value (e.g. 'yes')",
    (location) => {
      localStorage.setItem(LOCATION_KEYS[location], "yes");
      expect(isWatchBarLocationVisible(location)).toBe(false);
    },
  );

  it("falls back to true and logs a warn when getItem throws (media, SecurityError)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(isWatchBarMediaVisible("audio")).toBe(true);
    expectLoggedFailure("watch-bar-media-read-failed:SecurityError");
  });

  it("falls back to true and logs a warn when getItem throws (location, SecurityError)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(isWatchBarLocationVisible("recentFiles")).toBe(true);
    expectLoggedFailure("watch-bar-location-read-failed:SecurityError");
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

describe("watch bar setters / setResumePlaybackEnabled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each(ALL_MEDIA)(
    "writes the stringified value under the %s media key and reads it back",
    (media) => {
      setWatchBarMediaVisible(media, false);
      expect(localStorage.getItem(MEDIA_KEYS[media])).toBe("false");
      expect(isWatchBarMediaVisible(media)).toBe(false);

      setWatchBarMediaVisible(media, true);
      expect(localStorage.getItem(MEDIA_KEYS[media])).toBe("true");
      expect(isWatchBarMediaVisible(media)).toBe(true);
    },
  );

  it.each(ALL_LOCATIONS)(
    "writes the stringified value under the %s location key and reads it back",
    (location) => {
      setWatchBarLocationVisible(location, false);
      expect(localStorage.getItem(LOCATION_KEYS[location])).toBe("false");
      expect(isWatchBarLocationVisible(location)).toBe(false);

      setWatchBarLocationVisible(location, true);
      expect(localStorage.getItem(LOCATION_KEYS[location])).toBe("true");
      expect(isWatchBarLocationVisible(location)).toBe(true);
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

    setWatchBarMediaVisible("audio", false);
    expect(listener).toHaveBeenCalledTimes(1);

    setWatchBarLocationVisible("myDrive", false);
    expect(listener).toHaveBeenCalledTimes(2);

    setResumePlaybackEnabled(false);
    expect(listener).toHaveBeenCalledTimes(3);

    window.removeEventListener(DISPLAY_SETTINGS_CHANGED_EVENT, listener);
  });

  it("still writes (and does not throw) when localStorage.setItem throws (media)", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(() => {
      setWatchBarMediaVisible("video", false);
    }).not.toThrow();
    expectLoggedFailure("watch-bar-media-write-failed:SecurityError");
  });

  it("still writes (and does not throw) when localStorage.setItem throws (location)", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(() => {
      setWatchBarLocationVisible("recentFiles", false);
    }).not.toThrow();
    expectLoggedFailure("watch-bar-location-write-failed:SecurityError");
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

    setWatchBarMediaVisible("audio", false);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it.each(ALL_KEYS)(
    "calls the listener for a storage event on the %s key",
    (key) => {
      const listener = vi.fn();
      const unsubscribe = subscribeDisplaySettings(listener);

      window.dispatchEvent(
        new StorageEvent("storage", { key, newValue: "false" }),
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
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "drplay_show_date_recent_files",
        newValue: "false",
      }),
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
        key: MEDIA_KEYS.audio,
        newValue: "true",
      }),
    );
    window.dispatchEvent(new Event(DISPLAY_SETTINGS_CHANGED_EVENT));
    expect(listener).not.toHaveBeenCalled();
  });
});

// The retired per-view Date column keys must have no effect whatsoever: only
// the watch-bar keys are read now, so a stale 'false' under an old key cannot
// silently hide anything.
describe("retired date-column keys", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("ignores drplay_show_date_recent_files and keeps the watch bar on by default", () => {
    localStorage.setItem("drplay_show_date_recent_files", "false");

    expect(isWatchBarLocationVisible("recentFiles")).toBe(true);
  });
});
