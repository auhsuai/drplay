// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  useDateColumnVisible,
  useResumePlaybackEnabled,
} from "./useDisplaySettings";
import {
  setDateColumnVisible,
  setResumePlaybackEnabled,
} from "../utils/displaySettings";

const RECENT_FILES_KEY = "drplay_show_date_recent_files";
const RESUME_KEY = "drplay_resume_from_last_position";

// The hooks exist so an OPEN view follows a toggle flipped in Settings without a
// restart: the setter's same-window custom event and the cross-window `storage`
// event both re-read the stored value into the hook's state.
describe("useDateColumnVisible", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("defaults to true when the key is missing", () => {
    const { result } = renderHook(() => useDateColumnVisible("recentFiles"));
    expect(result.current).toBe(true);
  });

  it("updates in place when a same-window setter flips the value", () => {
    const { result } = renderHook(() => useDateColumnVisible("recentFiles"));
    expect(result.current).toBe(true);

    act(() => {
      setDateColumnVisible("recentFiles", false);
    });

    expect(result.current).toBe(false);
  });

  it("follows a cross-window storage event for its own key", () => {
    const { result } = renderHook(() => useDateColumnVisible("recentFiles"));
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

  it("ignores changes to another date column", () => {
    const { result } = renderHook(() => useDateColumnVisible("recentFiles"));

    act(() => {
      setDateColumnVisible("myDrive", false);
    });

    expect(result.current).toBe(true);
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
