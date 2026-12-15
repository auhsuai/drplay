// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import type { RecentItem } from "../recentView";
import { setWatchBarLocationVisible } from "../../../utils/displaySettings";
import { FullRecentView } from "./FullRecentView";

// Watch bar wiring for the two Home full views: the SAME bar now applies to
// Recent Files and Recently Added, with every gate (media kind, view) applied
// inside the shared hook. The data comes from ONE bulk read (getWatchPositions),
// never from per-row fields.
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
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 92,
        start: i * 92,
      })),
    getTotalSize: () => count * 92,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
}));

vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));

// Only the bar input is surfaced: the card itself is covered elsewhere.
vi.mock("../../MainContent/components/SongCard", () => ({
  SongCard: ({
    item,
    watchProgress,
  }: {
    item: { id: string };
    watchProgress?: number | undefined;
  }) => (
    <div
      data-testid="song-card"
      data-item-id={item.id}
      data-watch-progress={String(watchProgress)}
    />
  ),
}));

const mocks = vi.hoisted(() => ({
  getWatchPositions: vi.fn(),
}));

vi.mock("../../../utils/history", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/history")>();
  return {
    ...actual,
    getWatchPositions: mocks.getWatchPositions,
  };
});

function makeItem(
  id: string,
  originalName: string,
  position?: { seconds: number; duration: number },
): RecentItem {
  return {
    id,
    title: originalName,
    artist: "",
    streamUrl: "",
    originalName,
    ...(position === undefined
      ? undefined
      : { watchPosition: position.seconds, watchDuration: position.duration }),
  };
}

const AUDIO = makeItem("a1", "song.mp3");
const VIDEO = makeItem("v1", "movie.mp4");
const UNPLAYED = makeItem("a2", "never-played.mp3");

function renderView(items: RecentItem[], title?: string) {
  return render(
    <FullRecentView
      recent={items}
      onBack={vi.fn()}
      onPlay={vi.fn()}
      token="tok"
      {...(title === undefined ? undefined : { title })}
    />,
  );
}

function barOf(container: HTMLElement, id: string): string | null | undefined {
  const card = container.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
  return card?.getAttribute("data-watch-progress");
}

beforeEach(() => {
  localStorage.clear();
  mocks.getWatchPositions.mockResolvedValue(
    new Map([
      ["a1", { watchPosition: 30, watchDuration: 120 }],
      ["v1", { watchPosition: 60, watchDuration: 120 }],
    ]),
  );
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

describe("FullRecentView watch bar — Recent Files", () => {
  it("shows 25% for the audio card and 50% for the video card (all gates on)", async () => {
    const { container } = renderView([AUDIO, VIDEO]);

    await waitFor(() => {
      expect(barOf(container, "a1")).toBe("25");
    });
    expect(barOf(container, "v1")).toBe("50");
  });

  it("hides both bars when the Recent Files location is off", async () => {
    localStorage.setItem("drplay_watch_bar_recent_files", "false");
    const { container } = renderView([AUDIO, VIDEO]);

    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalled();
    });
    expect(barOf(container, "a1")).toBe("undefined");
    expect(barOf(container, "v1")).toBe("undefined");
  });

  it("audio off drops only the audio bar; adding video off drops both", async () => {
    localStorage.setItem("drplay_watch_bar_audio", "false");
    const first = renderView([AUDIO, VIDEO]);

    await waitFor(() => {
      expect(barOf(first.container, "v1")).toBe("50");
    });
    expect(barOf(first.container, "a1")).toBe("undefined");

    cleanup();
    localStorage.setItem("drplay_watch_bar_video", "false");
    const second = renderView([AUDIO, VIDEO]);

    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalled();
    });
    expect(barOf(second.container, "a1")).toBe("undefined");
    expect(barOf(second.container, "v1")).toBe("undefined");
  });

  it("leaves a card without a stored position bar-less", async () => {
    const { container } = renderView([AUDIO, UNPLAYED]);

    await waitFor(() => {
      expect(barOf(container, "a1")).toBe("25");
    });
    expect(barOf(container, "a2")).toBe("undefined");
  });

  it("reacts to a location toggle flipped while the view is mounted", async () => {
    const { container } = renderView([AUDIO]);

    await waitFor(() => {
      expect(barOf(container, "a1")).toBe("25");
    });

    act(() => {
      setWatchBarLocationVisible("recentFiles", false);
    });

    await waitFor(() => {
      expect(barOf(container, "a1")).toBe("undefined");
    });
  });
});

describe("FullRecentView watch bar — Recently Added", () => {
  it("shows the bar in the Recently Added view too (all gates on)", async () => {
    const { container } = renderView([AUDIO, VIDEO], "Recently Added");

    await waitFor(() => {
      expect(barOf(container, "a1")).toBe("25");
    });
    expect(barOf(container, "v1")).toBe("50");
  });

  it("Recently Added has its OWN location key: turning it off hides the bars", async () => {
    localStorage.setItem("drplay_watch_bar_recently_added", "false");
    const { container } = renderView([AUDIO, VIDEO], "Recently Added");

    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalled();
    });
    expect(barOf(container, "a1")).toBe("undefined");
    expect(barOf(container, "v1")).toBe("undefined");
  });

  it("Recent Files being off does not affect the Recently Added view", async () => {
    localStorage.setItem("drplay_watch_bar_recent_files", "false");
    const { container } = renderView([AUDIO], "Recently Added");

    await waitFor(() => {
      expect(barOf(container, "a1")).toBe("25");
    });
  });
});
