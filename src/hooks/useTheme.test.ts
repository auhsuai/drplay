// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));

import { applyStoredTheme, useTheme } from "./useTheme";
import { SET_VIDEO_BACKDROP_COLOR_COMMAND } from "../lib/windowBackdrop";

// NOTE (B15-6): the FOUC itself (class applied before the first paint) is a
// timing property that jsdom cannot observe — these tests are the behavioral
// guard around the useLayoutEffect swap: the class MUST land on
// documentElement synchronously with the commit, on mount and on every
// theme/system change, and the media listener must detach on unmount.

type MediaListener = (event: MediaQueryListEvent) => void;

interface MediaQueryMock {
  listeners: Set<MediaListener>;
  setMatches: (value: boolean) => void;
}

// jsdom's matchMedia is a static stub (matches always false, no real change
// events) — install an observable stand-in with a programmable `matches` and a
// manual change broadcast.
function installMatchMedia(initialMatches: boolean): MediaQueryMock {
  const listeners = new Set<MediaListener>();
  let matches = initialMatches;
  const mql = {
    get matches() {
      return matches;
    },
    media: "(prefers-color-scheme: dark)",
    onchange: null,
    addEventListener: (_type: string, handler: MediaListener) => {
      listeners.add(handler);
    },
    removeEventListener: (_type: string, handler: MediaListener) => {
      listeners.delete(handler);
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn().mockReturnValue(mql),
  });
  return {
    listeners,
    setMatches: (value: boolean) => {
      matches = value;
      for (const listener of listeners) {
        listener({ matches: value } as MediaQueryListEvent);
      }
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  tauriMocks.invoke.mockClear();
  document.documentElement.classList.remove("light", "dark");
  document.body.style.removeProperty("--player-bg-solid");
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.body.style.removeProperty("--player-bg-solid");
  document.documentElement.classList.remove("light", "dark");
  // jsdom does not implement matchMedia here — drop the per-test stub instead
  // of restoring a captured method reference.
  Reflect.deleteProperty(window, "matchMedia");
});

describe("useTheme class application (B15-6 behavioral guard)", () => {
  it("applies the stored dark theme class on mount", () => {
    installMatchMedia(false);
    localStorage.setItem("drplay_theme", "dark");

    const { result } = renderHook(() => useTheme());

    expect(result.current.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("light")).toBe(false);
  });

  it("applies light when theme=system and the system preference is light", () => {
    installMatchMedia(false);
    renderHook(() => useTheme());
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });

  it("applies dark when theme=system and the system preference is dark", () => {
    installMatchMedia(true);
    renderHook(() => useTheme());
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("changeTheme swaps the class on documentElement and persists to localStorage", () => {
    installMatchMedia(false);
    const { result } = renderHook(() => useTheme());

    act(() => {
      result.current.setTheme("dark");
    });
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("light")).toBe(false);
    expect(localStorage.getItem("drplay_theme")).toBe("dark");

    act(() => {
      result.current.setTheme("light");
    });
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(localStorage.getItem("drplay_theme")).toBe("light");
  });

  it("system preference change re-applies the class only while theme=system", () => {
    const media = installMatchMedia(false);
    const { result } = renderHook(() => useTheme());
    expect(document.documentElement.classList.contains("light")).toBe(true);

    act(() => {
      media.setMatches(true);
    });
    expect(result.current.theme).toBe("system");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Explicit theme: an OS preference flip must not override the user choice.
    act(() => {
      result.current.setTheme("light");
    });
    act(() => {
      media.setMatches(false);
    });
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });

  it("removes the media listener on unmount", () => {
    const media = installMatchMedia(false);
    const { unmount } = renderHook(() => useTheme());
    expect(media.listeners.size).toBe(1);
    unmount();
    expect(media.listeners.size).toBe(0);
  });

  it("falls back to system when the stored theme value is invalid", () => {
    installMatchMedia(false);
    localStorage.setItem("drplay_theme", "neon");
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("system");
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });
});

describe("S4 window backdrop color follows the applied theme", () => {
  function backdropColors(): string[] {
    return (
      tauriMocks.invoke.mock.calls as unknown as Array<
        [string, { color?: string }]
      >
    )
      .filter((call) => call[0] === SET_VIDEO_BACKDROP_COLOR_COMMAND)
      .map((call) => call[1].color ?? "");
  }

  it("pushes the body --player-bg-solid on mount, theme change and system change", () => {
    const media = installMatchMedia(false);
    document.body.style.setProperty("--player-bg-solid", "#f3f4f6");

    const { result } = renderHook(() => useTheme());
    expect(backdropColors()).toEqual(["#f3f4f6"]);

    document.body.style.setProperty("--player-bg-solid", "#121212");
    act(() => {
      result.current.setTheme("dark");
    });
    expect(backdropColors()).toEqual(["#f3f4f6", "#121212"]);

    document.body.style.setProperty("--player-bg-solid", "#f3f4f6");
    act(() => {
      media.setMatches(true);
    });
    // Explicit dark theme ignores the OS preference change (no re-apply).
    expect(backdropColors()).toEqual(["#f3f4f6", "#121212"]);

    act(() => {
      result.current.setTheme("system");
    });
    expect(backdropColors()).toEqual(["#f3f4f6", "#121212", "#f3f4f6"]);

    document.body.style.setProperty("--player-bg-solid", "#121212");
    act(() => {
      media.setMatches(false);
    });
    const colors = backdropColors();
    expect(colors[colors.length - 1]).toBe("#121212");
  });
});

// Sync feature: a theme pulled from the cloud is written to localStorage by
// `applySyncedSettings` and announced with the same-window `drplay-theme-changed`
// event (the DOM `storage` event never fires for a same-window write). Without
// these listeners the synced value would only take effect after a reload.
describe("useTheme listens for external theme changes", () => {
  it("re-reads the theme on a cross-window storage event for drplay_theme", () => {
    installMatchMedia(false);
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("system");

    localStorage.setItem("drplay_theme", "dark");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "drplay_theme",
          newValue: "dark",
        }),
      );
    });

    expect(result.current.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("re-reads the theme on the drplay-theme-changed event", () => {
    installMatchMedia(false);
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("system");

    localStorage.setItem("drplay_theme", "light");
    act(() => {
      window.dispatchEvent(new Event("drplay-theme-changed"));
    });

    expect(result.current.theme).toBe("light");
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });

  it("ignores storage events for other keys", () => {
    installMatchMedia(false);
    const { result } = renderHook(() => useTheme());

    localStorage.setItem("drplay_theme", "dark");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "drplay_language",
          newValue: "vi",
        }),
      );
    });

    expect(result.current.theme).toBe("system");
  });

  it("detaches both listeners on unmount", () => {
    installMatchMedia(false);
    const { result, unmount } = renderHook(() => useTheme());
    unmount();

    localStorage.setItem("drplay_theme", "dark");
    act(() => {
      window.dispatchEvent(new Event("drplay-theme-changed"));
    });

    // State is frozen after unmount: no act() warning, no update.
    expect(result.current.theme).toBe("system");
  });
});

// B20-3: applyStoredTheme is the pre-mount bootstrap entry point used by
// main.tsx BEFORE createRoot — it must share the hook's read/resolve logic
// (same contract: dark | system+matchMedia | invalid/throwing -> system).
describe("applyStoredTheme (pre-mount FOUC bootstrap)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("applies the stored dark class and returns the stored theme", () => {
    localStorage.setItem("drplay_theme", "dark");

    expect(applyStoredTheme()).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("light")).toBe(false);
  });

  it("resolves system through matchMedia and returns 'system'", () => {
    installMatchMedia(true);

    expect(applyStoredTheme()).toBe("system");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("falls back to system for an invalid value and for a throwing getItem", () => {
    installMatchMedia(false);
    localStorage.setItem("drplay_theme", "neon");
    expect(applyStoredTheme()).toBe("system");
    expect(document.documentElement.classList.contains("light")).toBe(true);

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(applyStoredTheme()).toBe("system");
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });
});
