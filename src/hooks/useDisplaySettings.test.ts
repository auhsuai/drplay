// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  useResumePlaybackEnabled,
  useWatchBarLocationVisible,
  useWatchBarMediaVisible,
} from "./useDisplaySettings";
import {
  setResumePlaybackEnabled,
  setWatchBarLocationVisible,
  setWatchBarMediaVisible,
} from "../utils/displaySettings";

const AUDIO_KEY = "drplay_watch_bar_audio";
const VIDEO_KEY = "drplay_watch_bar_video";
const RECENT_FILES_KEY = "drplay_watch_bar_recent_files";
const MY_DRIVE_KEY = "drplay_watch_bar_my_drive";
const LIKED_KEY = "drplay_watch_bar_liked";
const RESUME_KEY = "drplay_resume_from_last_position";

// The hooks exist so an OPEN view follows a toggle flipped in Settings without a
// restart: the setter's same-window custom event and the cross-window `storage`
// event both re-read the stored value into the hook's state.
describe("useWatchBarMediaVisible", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("defaults to true when the key is missing", () => {
    const { result } = renderHook(() => useWatchBarMediaVisible("audio"));
    expect(result.current).toBe(true);
  });

  it("updates in place when a same-window setter flips the value", () => {
    const { result } = renderHook(() => useWatchBarMediaVisible("audio"));
    expect(result.current).toBe(true);

    act(() => {
      setWatchBarMediaVisible("audio", false);
    });

    expect(result.current).toBe(false);
  });

  it("follows a cross-window storage event for its own key", () => {
    const { result } = renderHook(() => useWatchBarMediaVisible("audio"));
    expect(result.current).toBe(true);

    act(() => {
      localStorage.setItem(AUDIO_KEY, "false");
      window.dispatchEvent(
        new StorageEvent("storage", { key: AUDIO_KEY, newValue: "false" }),
      );
    });

    expect(result.current).toBe(false);
  });

  it("ignores changes to the other media kind (video)", () => {
    const { result } = renderHook(() => useWatchBarMediaVisible("audio"));

    act(() => {
      setWatchBarMediaVisible("video", false);
    });

    expect(result.current).toBe(true);
    expect(localStorage.getItem(VIDEO_KEY)).toBe("false");
  });
});

describe("useWatchBarLocationVisible", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("defaults to true when the key is missing", () => {
    const { result } = renderHook(() =>
      useWatchBarLocationVisible("recentFiles"),
    );
    expect(result.current).toBe(true);
  });

  it("updates in place when a same-window setter flips the value", () => {
    const { result } = renderHook(() =>
      useWatchBarLocationVisible("recentFiles"),
    );
    expect(result.current).toBe(true);

    act(() => {
      setWatchBarLocationVisible("recentFiles", false);
    });

    expect(result.current).toBe(false);
  });

  it("follows a cross-window storage event for its own key", () => {
    const { result } = renderHook(() =>
      useWatchBarLocationVisible("recentFiles"),
    );
    expect(result.current).toBe(true);

    act(() => {
      localStorage.setItem(RECENT_FILES_KEY, "false");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: RECENT_FILES_KEY,
          newValue: "false",
        }),
      );
    });

    expect(result.current).toBe(false);
  });

  it("ignores changes to another location", () => {
    const { result } = renderHook(() =>
      useWatchBarLocationVisible("recentFiles"),
    );

    act(() => {
      setWatchBarLocationVisible("myDrive", false);
      setWatchBarLocationVisible("liked", false);
    });

    expect(result.current).toBe(true);
    expect(localStorage.getItem(MY_DRIVE_KEY)).toBe("false");
    expect(localStorage.getItem(LIKED_KEY)).toBe("false");
  });

  it("works for the Liked Songs location too", () => {
    const { result } = renderHook(() => useWatchBarLocationVisible("liked"));
    expect(result.current).toBe(true);

    act(() => {
      setWatchBarLocationVisible("liked", false);
    });

    expect(result.current).toBe(false);
  });
});

describe("useResumePlaybackEnabled", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("defaults to true when the key is missing", () => {
    const { result } = renderHook(() => useResumePlaybackEnabled());
    expect(result.current).toBe(true);
  });

  it("updates in place when the setter flips the value", () => {
    const { result } = renderHook(() => useResumePlaybackEnabled());
    expect(result.current).toBe(true);

    act(() => {
      setResumePlaybackEnabled(false);
    });

    expect(result.current).toBe(false);
  });

  it("follows a cross-window storage event", () => {
    const { result } = renderHook(() => useResumePlaybackEnabled());

    act(() => {
      localStorage.setItem(RESUME_KEY, "false");
      window.dispatchEvent(
        new StorageEvent("storage", { key: RESUME_KEY, newValue: "false" }),
      );
    });

    expect(result.current).toBe(false);
  });
});
