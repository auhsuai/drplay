// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVirtualizer } from "@tanstack/react-virtual";
import { LikedSongs } from "./LikedSongs";
import { DEBUG_EVENTS } from "../debug/debugEvents";
import en from "../../locales/en/translation.json";
import { TABS } from "../../utils/driveConstants";
import { requestLocateTabScrollRestore } from "../../utils/locateReturn";

// Resolve keys against the real en resources so assertions read the shipped
// copy instead of hard-coded fallbacks (HomeTab.test convention). The second
// arg (i18next options, e.g. {count}) is deliberately ignored — it must never
// leak into the render tree as a fallback value.
vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string) => resolveKey(key) ?? key,
    }),
  };
});

vi.mock("lucide-react", () => {
  const icons = ["Play", "Heart", "Music", "Pin"];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

const pinMocks = vi.hoisted(() => ({ pinnedIds: new Set<string>() }));
vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => pinMocks.pinnedIds,
}));

const mocks = vi.hoisted(() => ({
  getFavorites: vi.fn(),
  removeFavorite: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
  getWatchPositions: vi.fn(),
}));

vi.mock("../../utils/favorites", () => ({
  getFavorites: mocks.getFavorites,
  removeFavorite: mocks.removeFavorite,
  FAVORITES_UPDATED_EVENT: "favorites-updated",
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
// The row's watch bar is fed by the SAME bulk read the other library views use
// (one call per listing), so the IDB contract itself stays covered by
// history.test.ts / the hook test.
vi.mock("../../utils/history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/history")>();
  return {
    ...actual,
    getWatchPositions: mocks.getWatchPositions,
  };
});
vi.mock("../components/MoreMenu", () => ({ MoreMenu: () => null }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 64,
        start: i * 64,
      })),
    getTotalSize: () => count * 64,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
  })),
}));

const TRACK = {
  id: "t1",
  title: "Liked Track 1",
  artist: "Artist 1",
  streamUrl: "https://example.com/t1.mp3",
};

function dispatchLikedEmpty() {
  act(() => {
    window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.LIKED_EMPTY));
  });
}

function renderView() {
  return render(<LikedSongs onPlay={vi.fn()} />);
}

// Default: no stored positions. Individual watch-bar tests override this.
beforeEach(() => {
  localStorage.clear();
  pinMocks.pinnedIds = new Set<string>();
  mocks.getWatchPositions.mockResolvedValue(new Map());
});

describe("LikedSongs debug empty trigger", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders the loaded favorites before the debug trigger", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    expect(await screen.findByText("Liked Track 1")).not.toBeNull();
    expect(screen.queryByText("No liked items yet")).toBeNull();
  });

  it("dispatches LIKED_EMPTY -> empty state replaces the loaded list", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    await screen.findByText("Liked Track 1");

    dispatchLikedEmpty();

    expect(screen.getByText("No liked items yet")).not.toBeNull();
    expect(
      screen.getByText("Tap the heart on an item to save it here."),
    ).not.toBeNull();
    expect(screen.queryByText("Liked Track 1")).toBeNull();
  });

  it("dispatches LIKED_EMPTY while favorites are still loading -> no crash, empty state stays", async () => {
    mocks.getFavorites.mockImplementation(
      () => new Promise<(typeof TRACK)[]>(() => {}),
    );
    renderView();
    await act(async () => {
      await Promise.resolve();
    });
    // favorites starts empty (no skeleton branch exists), so the empty state
    // is already on screen while the real load is pending.
    expect(screen.getByText("No liked items yet")).not.toBeNull();

    dispatchLikedEmpty();

    expect(screen.getByText("No liked items yet")).not.toBeNull();
  });

  it("unmount -> dispatching LIKED_EMPTY is a no-op (listener cleaned up)", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    const { unmount } = renderView();
    await screen.findByText("Liked Track 1");

    unmount();
    expect(() => {
      dispatchLikedEmpty();
    }).not.toThrow();
  });
});

// Guard sau khi xoá catch chết ở caller (P2-13a-10): loadFavorites tự nuốt lỗi
// và là nguồn captureError DUY NHẤT — reject không được log 2 lần.
describe("LikedSongs load error handling (P2-13a-10)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("getFavorites reject → captureError gọi đúng 1 lần với ngữ cảnh load-favorites", async () => {
    mocks.getFavorites.mockRejectedValue(new Error("db-down"));
    renderView();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.captureError).toHaveBeenCalledTimes(1);
    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "LikedSongs",
        message: "failed-to-load-favorites: db-down",
      }),
    );
  });
});

// P2-13a-7: the row controls are hidden until hover; keyboard focus inside the
// row must reveal them too (group-focus-within), otherwise focus is invisible.
describe("LikedSongs hover-reveal controls (P2-13a-7)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("reveals the row controls when focus is within the row", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    await screen.findByText("Liked Track 1");

    const unlike = screen.getByTitle("Remove from Liked");
    expect(unlike.parentElement?.className).toContain(
      "group-focus-within:opacity-100",
    );
  });

  it("overlays the row controls instead of reserving layout width so the name takes the full row", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    await screen.findByText("Liked Track 1");

    const unlike = screen.getByTitle("Remove from Liked");
    const controls = unlike.parentElement as HTMLElement;
    expect(controls.className).toContain("absolute");
    expect(controls.className).toContain("right-2");
    expect(controls.className).toContain("pointer-events-none");
    expect(controls.className).toContain("group-hover:pointer-events-auto");
    const nameTrack = screen.getByText("Liked Track 1")
      .parentElement as HTMLElement;
    expect(nameTrack.className).toContain("flex-1");
    expect(nameTrack.className).toContain("min-w-0");
  });
});

describe("LikedSongs keyboard card navigation setting", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.clear();
  });

  function rowEl(title: string): HTMLElement {
    const row = screen.getByText(title).closest("div[role='button']");
    if (row === null) throw new Error(`expected row button for ${title}`);
    return row as HTMLElement;
  }

  it("ON: row is tabbable and Enter/click play", async () => {
    const onPlay = vi.fn();
    mocks.getFavorites.mockResolvedValue([TRACK]);
    render(<LikedSongs onPlay={onPlay} />);
    await screen.findByText("Liked Track 1");
    const row = rowEl("Liked Track 1");
    expect(row.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.click(row);
    expect(onPlay).toHaveBeenCalledTimes(2);
  });

  it("OFF: row leaves the tab order, ignores Enter/Space, still plays on click", async () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "false");
    const onPlay = vi.fn();
    mocks.getFavorites.mockResolvedValue([TRACK]);
    render(<LikedSongs onPlay={onPlay} />);
    await screen.findByText("Liked Track 1");
    const row = rowEl("Liked Track 1");
    expect(row.getAttribute("tabindex")).toBe("-1");
    expect(row.getAttribute("data-keyboard-card-nav")).toBe("off");
    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.keyDown(row, { key: " " });
    expect(onPlay).not.toHaveBeenCalled();
    fireEvent.click(row);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });
});

// MyDrive parity: SongCard lifts on hover (group-hover:-translate-y-1 +
// hover:shadow-md). The focusable row root is the stationary hitbox; the inner
// card is the visual that lifts so the hover state cannot oscillate when the
// pointer rests near the row's bottom edge.
describe("LikedSongs row hover lift (MyDrive parity)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function rowEl(title: string): HTMLElement {
    const row = screen.getByText(title).closest("div[role='button']");
    if (row === null) throw new Error(`expected row button for ${title}`);
    return row as HTMLElement;
  }

  function innerEl(title: string): HTMLElement {
    return rowEl(title).firstElementChild as HTMLElement;
  }

  it("inner card carries the hover lift, shadow and transition duration; root hitbox stays put", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    await screen.findByText("Liked Track 1");

    const row = rowEl("Liked Track 1");
    const inner = innerEl("Liked Track 1");
    expect(row.className).toContain("group");
    expect(row.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(inner.className).toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).toContain("duration-300");
    expect(inner.className).toContain("active:scale-[0.99]");
  });

  it("root never translates on hover; only the inner card uses group-hover:-translate-y-1", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    await screen.findByText("Liked Track 1");

    const row = rowEl("Liked Track 1");
    expect(row.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(innerEl("Liked Track 1").className).toContain(
      "group-hover:-translate-y-1",
    );
    expect(row.className).toContain("group");
  });

  it("keeps estimateSize at 64px — the 8px slack already absorbs the lift", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    await screen.findByText("Liked Track 1");

    const calls = vi.mocked(useVirtualizer).mock.calls;
    const last = calls[calls.length - 1];
    expect(last?.[0].estimateSize(0)).toBe(64);
  });

  it("the playing row still lifts on the inner card (MyDrive parity: current card lifts too)", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    await screen.findByText("Liked Track 1");

    const row = rowEl("Liked Track 1");
    // No conditional guard strips the lift from the current row.
    expect(innerEl("Liked Track 1").className).toContain(
      "group-hover:-translate-y-1",
    );
    expect(row.className).not.toContain("hover:-translate-y-1");
  });
});

// The liked row is a custom row (not SongCard), so it draws the SAME bar
// element with the same tokens/testids; the gate math stays shared through
// buildWatchBarProgress.
describe("LikedSongs watch bar", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.clearAllMocks();
  });

  const AUDIO_FAVORITE = {
    ...TRACK,
    originalName: "liked-song.mp3",
  };

  function fillWidth(): string | null {
    const fill = screen.queryByTestId("song-card-watch-progress-fill");
    return fill === null ? null : fill.style.width;
  }

  it("draws the 25% bar for a favorite with a stored position", async () => {
    mocks.getFavorites.mockResolvedValue([AUDIO_FAVORITE]);
    mocks.getWatchPositions.mockResolvedValue(
      new Map([[TRACK.id, { watchPosition: 30, watchDuration: 120 }]]),
    );
    renderView();
    await screen.findByText("Liked Track 1");

    await waitFor(() => {
      expect(fillWidth()).toBe("25%");
    });
    expect(screen.getByTestId("song-card-watch-progress")).toBeTruthy();
  });

  it("draws no bar when the Liked location is off", async () => {
    localStorage.setItem("drplay_watch_bar_liked", "false");
    mocks.getFavorites.mockResolvedValue([AUDIO_FAVORITE]);
    mocks.getWatchPositions.mockResolvedValue(
      new Map([[TRACK.id, { watchPosition: 30, watchDuration: 120 }]]),
    );
    renderView();
    await screen.findByText("Liked Track 1");

    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("song-card-watch-progress")).toBeNull();
  });

  it("draws no bar for audio when the audio media toggle is off (video toggle is irrelevant here)", async () => {
    localStorage.setItem("drplay_watch_bar_audio", "false");
    mocks.getFavorites.mockResolvedValue([AUDIO_FAVORITE]);
    mocks.getWatchPositions.mockResolvedValue(
      new Map([[TRACK.id, { watchPosition: 30, watchDuration: 120 }]]),
    );
    renderView();
    await screen.findByText("Liked Track 1");

    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("song-card-watch-progress")).toBeNull();
  });

  it("keeps the audio bar when only the video toggle is off", async () => {
    localStorage.setItem("drplay_watch_bar_video", "false");
    mocks.getFavorites.mockResolvedValue([AUDIO_FAVORITE]);
    mocks.getWatchPositions.mockResolvedValue(
      new Map([[TRACK.id, { watchPosition: 30, watchDuration: 120 }]]),
    );
    renderView();
    await screen.findByText("Liked Track 1");

    await waitFor(() => {
      expect(fillWidth()).toBe("25%");
    });
  });

  it("draws no bar for a favorite with no stored position", async () => {
    mocks.getFavorites.mockResolvedValue([AUDIO_FAVORITE]);
    renderView();
    await screen.findByText("Liked Track 1");

    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("song-card-watch-progress")).toBeNull();
  });
});

describe("LikedSongs pin badge", () => {
  afterEach(() => {
    cleanup();
    pinMocks.pinnedIds = new Set<string>();
    vi.clearAllMocks();
  });

  it("shows a Pin badge inside the row icon box for a pinned track and drops it when unpinned", async () => {
    pinMocks.pinnedIds = new Set([TRACK.id]);
    mocks.getFavorites.mockResolvedValue([TRACK]);
    const { rerender } = renderView();
    await screen.findByText("Liked Track 1");

    const badge = screen.getByTestId("pin-badge");
    expect(badge.className).toContain("absolute");
    expect(badge.className).toContain("top-0.5");
    expect(badge.className).toContain("right-0.5");
    expect(badge.className).toContain("pointer-events-none");
    expect(badge.className).toContain("bg-black/60");
    expect(badge.className).toContain("rounded-full");
    expect(badge.className).toContain("p-0.5");
    expect(badge.parentElement?.className).toContain("w-10");
    expect(badge.parentElement?.className).toContain("h-10");
    expect(badge.parentElement?.className).toContain("relative");

    pinMocks.pinnedIds = new Set<string>();
    rerender(<LikedSongs onPlay={vi.fn()} />);
    expect(screen.queryByTestId("pin-badge")).toBeNull();
  });

  it("does not show a Pin badge for an unpinned liked track", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    renderView();
    await screen.findByText("Liked Track 1");

    expect(screen.queryByTestId("pin-badge")).toBeNull();
  });
});

describe("LikedSongs right-click locate skips Sports", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("does not dispatch locate-file when right-clicking a Sports liked track", async () => {
    localStorage.setItem("drplay_hhpanda_gate_enabled", "true");
    const sportsTrack = {
      ...TRACK,
      id: "sports-match:abc123",
      title: "Home vs Away",
      source: "sports",
    };
    mocks.getFavorites.mockResolvedValue([sportsTrack]);
    const locateSpy = vi.fn();
    window.addEventListener("locate-file", locateSpy);
    try {
      renderView();
      await screen.findByText("Home vs Away");

      fireEvent.contextMenu(screen.getByText("Home vs Away"));

      expect(locateSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("locate-file", locateSpy);
    }
  });

  it("still dispatches locate-file for a non-Sports liked track", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    const locateSpy = vi.fn();
    window.addEventListener("locate-file", locateSpy);
    try {
      renderView();
      await screen.findByText("Liked Track 1");

      fireEvent.contextMenu(screen.getByText("Liked Track 1"));

      expect(locateSpy).toHaveBeenCalledTimes(1);
      expect(
        (locateSpy.mock.calls[0]?.[0] as CustomEvent).detail,
      ).toMatchObject({ fileId: TRACK.id });
    } finally {
      window.removeEventListener("locate-file", locateSpy);
    }
  });
});

describe("LikedSongs locate return scroll restore (slice 4.3)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("re-applies the saved scroll offset once favorites render after remount", async () => {
    mocks.getFavorites.mockResolvedValue([TRACK]);
    requestLocateTabScrollRestore(TABS.likedSongs, 180);
    const { container } = renderView();
    await screen.findByText("Liked Track 1");

    const main = container.querySelector("main");
    expect(main?.scrollTop).toBe(180);
  });
});
