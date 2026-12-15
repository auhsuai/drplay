// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from "@testing-library/react";
import { FullRecentView } from "./FullRecentView";
import en from "../../../locales/en/translation.json";
import type { Track } from "../../../types";

const mocks = vi.hoisted(() => ({
  driveApi: {
    deleteFile: vi.fn(),
    moveFile: vi.fn(),
  },
  db: {
    files: { delete: vi.fn(), update: vi.fn() },
  },
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  getTrackMetadata: vi.fn(),
  getWatchPositions: vi.fn(),
}));

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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
    // Stub the plugin used by src/i18n.ts at module load (reached transitively
    // via MoreMenu → PinMenuItem → utils/pins → syncSettings → i18n).
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({
      // Mirrors i18next for the call shapes the code uses: a string
      // second arg is a fallback, an object is interpolation options
      // (incl. `count`, which picks the _one/_other plural form).
      // A naive `(key, fallback) => ...` mock returns the options
      // OBJECT for plural keys, which React then tries to render.
      t: (key: string, options?: Record<string, unknown> | string) => {
        let template = resolveKey(key);
        if (
          template === undefined &&
          typeof options === "object" &&
          typeof options.count === "number"
        ) {
          template = resolveKey(
            `${key}_${options.count === 1 ? "one" : "other"}`,
          );
        }
        if (template === undefined) {
          return typeof options === "string" ? options : key;
        }
        if (typeof options !== "object") {
          return template;
        }
        return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
          const value = options[name];
          return typeof value === "string" || typeof value === "number"
            ? String(value)
            : "";
        });
      },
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

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: mocks.getTrackMetadata,
}));

vi.mock("../../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../../db/db", () => ({ db: mocks.db }));
vi.mock("../../../utils/errorLog", () => ({
  captureError: mocks.captureError,
}));
vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../../utils/playlists", () => ({
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
}));
// The card's watch bar is fed by the shared bulk read (one call per listing),
// not by per-row fields — see FullRecentView.watchBar.test.tsx for the gates.
vi.mock("../../../utils/history", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/history")>();
  return {
    ...actual,
    getWatchPositions: mocks.getWatchPositions,
  };
});

function makeTrack(id: string, title: string): Track {
  return {
    id,
    title,
    artist: "Artist",
    streamUrl: "",
    parentId: "parent-1",
    parentName: "Folder One",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.getWatchPositions.mockResolvedValue(new Map());
  mocks.getPlaylists.mockResolvedValue([]);
  mocks.driveApi.deleteFile.mockResolvedValue({
    id: "t1",
    name: "x",
    mimeType: "audio/mpeg",
    trashed: true,
    isFolder: false,
    parentId: "p",
  });
  mocks.getTrackMetadata.mockResolvedValue({
    title: "",
    artist: null,
    duration: 0,
    size: 0,
    pictureData: null,
    pictureFormat: undefined,
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function renderRecent(tracks: Track[]) {
  return render(
    <FullRecentView
      recent={tracks}
      onBack={vi.fn()}
      onPlay={vi.fn()}
      token="tok"
    />,
  );
}

describe("FullRecentView title prop", () => {
  it('defaults to "Recent Files" when title is not provided', () => {
    renderRecent([makeTrack("t1", "Alpha")]);
    const span = screen.getByText("Recent Files");
    expect(span).toBeTruthy();
    expect(span.getAttribute("title")).toBe("Recent Files");
  });

  it("renders the provided title (Recently Added path)", () => {
    render(
      <FullRecentView
        recent={[makeTrack("t1", "Alpha")]}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
        title="Recently Added"
      />,
    );
    const span = screen.getByText("Recently Added");
    expect(span).toBeTruthy();
    expect(span.getAttribute("title")).toBe("Recently Added");
  });
});

describe("FullRecentView menu delete flow", () => {
  it("shows the 3-dot menu on each recent track card (hideMenu removed)", () => {
    renderRecent([makeTrack("t1", "Alpha"), makeTrack("t2", "Beta")]);
    // By accessible name: the view also renders the sort dropdown trigger,
    // which carries aria-haspopup="menu" as well.
    const triggers = screen.getAllByRole("button", { name: "More actions" });
    expect(triggers.length).toBe(2);
  });

  it("recent menu shows exactly the curated items (no Select Multiple / Move to)", () => {
    renderRecent([makeTrack("t1", "Alpha")]);
    const trigger = screen.getByRole("button", { name: "More actions" });
    fireEvent.click(trigger);
    const menu = document.body.querySelector('[role="menu"]') as HTMLElement;
    const names = Array.from(menu.querySelectorAll("button")).map(
      (b) => b.textContent?.trim() ?? "",
    );
    expect(names.sort()).toEqual([
      "Add to playlist",
      "Copy link",
      "Delete",
      "Download file",
      "Pin to top",
      "Show file location",
    ]);
  });

  it("closes the right-click menu after Download file and keeps the dialog open", () => {
    const { container } = renderRecent([makeTrack("t1", "Alpha")]);
    const card = Array.from(
      container.querySelectorAll<HTMLElement>(".cursor-pointer"),
    ).find((el) => el.textContent?.includes("Alpha"));
    expect(card).not.toBeUndefined();

    fireEvent.contextMenu(card as HTMLElement);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "Download file" }));

    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    // The dialog's name field is pre-filled with the track name. Scoped by
    // its label because the view itself also renders a search textbox.
    expect(screen.getByRole("textbox", { name: "File name" })).toHaveValue(
      "Alpha - Artist",
    );
  });

  it("deleting a track removes it from the visible list (local removal)", async () => {
    renderRecent([makeTrack("t1", "Alpha"), makeTrack("t2", "Beta")]);
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Beta")).toBeTruthy();

    const trigger = screen.getAllByRole("button", {
      name: "More actions",
    })[0] as HTMLButtonElement;
    fireEvent.click(trigger);
    const menu = document.body.querySelector('[role="menu"]') as HTMLElement;
    fireEvent.click(
      Array.from(menu.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Delete",
      ) as HTMLButtonElement,
    );
    expect(screen.getByText("Move to Trash?")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(mocks.driveApi.deleteFile).toHaveBeenCalledWith("tok", "t1");
    });
    await waitFor(() => {
      expect(mocks.db.files.delete).toHaveBeenCalledWith(["default", "t1"]);
    });
    await waitFor(() => {
      expect(screen.queryByText("Alpha")).toBeNull();
    });
    expect(screen.getByText("Beta")).toBeTruthy();
  });
});

describe("FullRecentView accessible names (P2-11-2)", () => {
  it("back button has an accessible name and calls onBack", () => {
    const onBack = vi.fn();
    render(
      <FullRecentView
        recent={[makeTrack("t1", "Alpha")]}
        onBack={onBack}
        onPlay={vi.fn()}
        token="tok"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe("FullRecentView play context (P2-11-3)", () => {
  const findCard = (title: string): HTMLElement => {
    const card = Array.from(
      document.querySelectorAll<HTMLElement>(".cursor-pointer"),
    ).find((el) => el.textContent?.includes(title));
    if (!card) throw new Error(`card not found: ${title}`);
    return card;
  };

  it("strips viewDate from the played track, every queue item, and keeps the source RecentItem intact", () => {
    const onPlay = vi.fn();
    const withDate = { ...makeTrack("t1", "Alpha"), viewDate: 12345 };
    const queueMate = { ...makeTrack("t2", "Bravo"), viewDate: 67890 };
    const sourceSnapshot = JSON.stringify([withDate, queueMate]);
    render(
      <FullRecentView
        recent={[withDate, queueMate]}
        onBack={vi.fn()}
        onPlay={onPlay}
        token="tok"
      />,
    );

    fireEvent.click(findCard("Alpha"));

    expect(onPlay).toHaveBeenCalledTimes(1);
    const [played, queue] = onPlay.mock.calls[0] as [Track, Track[]];
    // The view-only field must never cross the playback boundary.
    expect("viewDate" in played).toBe(false);
    expect(queue.every((item) => !("viewDate" in item))).toBe(true);
    // Legit Track props survive the conversion. Queue order follows the
    // default date-desc sort (queueMate's viewDate is newer, so it leads).
    expect(played).toEqual(makeTrack("t1", "Alpha"));
    expect(queue.map((item) => item.id)).toEqual(["t2", "t1"]);
    // The source RecentItem objects are not mutated.
    expect(JSON.stringify([withDate, queueMate])).toBe(sourceSnapshot);
    expect(withDate.viewDate).toBe(12345);
    expect(queueMate.viewDate).toBe(67890);
  });

  it("strips watchPosition/watchDuration from the played track AND the queue (they are view-only)", () => {
    const onPlay = vi.fn();
    const withProgress = {
      ...makeTrack("t1", "Alpha"),
      viewDate: 12345,
      watchPosition: 150,
      watchDuration: 600,
    };
    const queueMate = {
      ...makeTrack("t2", "Bravo"),
      viewDate: 67890,
      watchPosition: 30,
      watchDuration: 900,
    };
    render(
      <FullRecentView
        recent={[withProgress, queueMate]}
        onBack={vi.fn()}
        onPlay={onPlay}
        token="tok"
      />,
    );

    fireEvent.click(findCard("Alpha"));

    const [played, queue] = onPlay.mock.calls[0] as [Track, Track[]];
    // Neither watch field may reach the playback queue or the verbatim
    // persisted history rows (same contract as viewDate).
    expect("watchPosition" in played).toBe(false);
    expect("watchDuration" in played).toBe(false);
    expect(
      queue.every(
        (item) => !("watchPosition" in item) && !("watchDuration" in item),
      ),
    ).toBe(true);
    expect(played).toEqual(makeTrack("t1", "Alpha"));
  });

  it("shows the cyan watch bar on Recent Files cards only when a position is known", async () => {
    mocks.getWatchPositions.mockResolvedValue(
      new Map([["t1", { watchPosition: 300, watchDuration: 1200 }]]),
    );
    const onPlay = vi.fn();
    const withProgress = {
      ...makeTrack("t1", "Alpha"),
      watchPosition: 300,
      watchDuration: 1200,
    };
    const withoutProgress = makeTrack("t2", "Bravo");
    render(
      <FullRecentView
        recent={[withProgress, withoutProgress]}
        onBack={vi.fn()}
        onPlay={onPlay}
        token="tok"
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId("song-card-watch-progress")).toHaveLength(1);
    });
    const fill = screen.getAllByTestId("song-card-watch-progress-fill")[0];
    // 300 / 1200 = 25%.
    expect(fill?.style.width).toBe("25%");
  });

  it("Recently Added follows its OWN location key: off hides the bars", async () => {
    // Both full views can draw the bar now; the Recently Added view is gated by
    // its own key (not by the source of the list, as it was before).
    localStorage.setItem("drplay_watch_bar_recently_added", "false");
    mocks.getWatchPositions.mockResolvedValue(
      new Map([["t1", { watchPosition: 300, watchDuration: 1200 }]]),
    );
    const recentItem = {
      ...makeTrack("t1", "Alpha"),
      watchPosition: 300,
      watchDuration: 1200,
    };
    render(
      <FullRecentView
        recent={[recentItem]}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
        title="Recently Added"
      />,
    );
    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("song-card-watch-progress")).toBeNull();
  });

  it("builds the queue from the CURRENT filtered list after a search narrows it", () => {
    const onPlay = vi.fn();
    render(
      <FullRecentView
        recent={[
          makeTrack("t1", "Alpha"),
          makeTrack("t2", "Bravo"),
          makeTrack("t3", "Charlie"),
        ]}
        onBack={vi.fn()}
        onPlay={onPlay}
        token="tok"
      />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Search…" }), {
      target: { value: "Alpha" },
    });

    fireEvent.click(findCard("Alpha"));

    expect(onPlay).toHaveBeenCalledTimes(1);
    const [played, queue] = onPlay.mock.calls[0] as [Track, Track[]];
    expect(played.id).toBe("t1");
    expect(queue.map((track) => track.id)).toEqual(["t1"]);
  });

  it("builds the queue from the CURRENT filtered list after the list grows (memo churn)", () => {
    const onPlay = vi.fn();
    const alpha = makeTrack("t1", "Alpha");
    const { rerender } = render(
      <FullRecentView
        recent={[alpha]}
        onBack={vi.fn()}
        onPlay={onPlay}
        token="tok"
      />,
    );

    rerender(
      <FullRecentView
        recent={[alpha, makeTrack("t2", "Bravo")]}
        onBack={vi.fn()}
        onPlay={onPlay}
        token="tok"
      />,
    );

    fireEvent.click(findCard("Alpha"));

    expect(onPlay).toHaveBeenCalledTimes(1);
    const [, queue] = onPlay.mock.calls[0] as [Track, Track[]];
    expect(queue.map((track) => track.id)).toEqual(["t1", "t2"]);
  });
});

describe("FullRecentView now-playing highlight (currentTrack prop)", () => {
  afterEach(() => {
    cleanup();
  });

  const cardByTitle = (title: string): HTMLDivElement | null => {
    const cards = document.querySelectorAll<HTMLDivElement>(".p-3");
    return (
      Array.from(cards).find((c) => c.textContent?.includes(title)) ?? null
    );
  };

  it("marks only the track matching currentTrack.id as playing (hover-like gray, blue title)", () => {
    const tracks = [makeTrack("t1", "Alpha"), makeTrack("t2", "Beta")];
    render(
      <FullRecentView
        recent={tracks}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
        currentTrack={tracks[0]}
      />,
    );
    const alpha = cardByTitle("Alpha");
    const beta = cardByTitle("Beta");
    expect(alpha).not.toBeNull();
    expect(alpha?.className).toContain("bg-gray-100 dark:bg-[#2a2b2f]");
    expect(alpha?.className).not.toContain("bg-brand-primary/10");
    expect(alpha?.querySelector("h3")?.className).toContain("text-brand-text!");
    expect(beta?.className).not.toContain("bg-gray-100 dark:bg-[#2a2b2f]");
    expect(beta?.querySelector("h3")?.className).not.toContain(
      "text-brand-text!",
    );
  });

  it("leaves every card idle when currentTrack is null/undefined", () => {
    const tracks = [makeTrack("t1", "Alpha")];
    render(
      <FullRecentView
        recent={tracks}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
      />,
    );
    const alpha = cardByTitle("Alpha");
    expect(alpha?.className).not.toContain("bg-gray-100 dark:bg-[#2a2b2f]");
    expect(alpha?.querySelector("h3")?.className).not.toContain(
      "text-brand-text!",
    );
  });
});
