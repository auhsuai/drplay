// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import { MainContent } from "./index";
import { db, type DriveFile } from "../../../db/db";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { resetSearchWorkerState } from "../../../search/search.worker";
import type { Track } from "../../../types";

// Mouse selection wiring on the REAL My Drive stack (real useDriveExplorer,
// real VirtualizedSongList/SongCard): Ctrl/Shift clicks must route through the
// shared helper and never fall through to play/open, while a plain click
// outside selection mode keeps the pre-existing play/open behaviour.

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(null),
  isTauri: () => false,
}));

// jsdom has no layout: render every row so the rows are the subject here
// (windowing itself is covered by MainContent.windowing.test).
const scrollToIndexSpy = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(
    ({
      count,
      getItemKey,
    }: {
      count: number;
      getItemKey?: (index: number) => string | number;
    }) => ({
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({
          index,
          key: getItemKey ? getItemKey(index) : index,
          start: index * 92,
          size: 92,
        })),
      getTotalSize: () => count * 92,
      measureElement: vi.fn(),
      scrollToIndex: scrollToIndexSpy,
      scrollToOffset: vi.fn(),
      containerRef: { current: document.createElement("div") },
      isScrolling: false,
      scrollOffset: null,
      takeSnapshot: () => [],
    }),
  ),
}));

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
      // Options-aware so count-based copy ("{{count}} items selected") can be
      // asserted verbatim instead of as the raw template.
      t: (key: string, optionsOrFallback?: unknown): string => {
        const resolved = resolveKey(key);
        const fallback =
          typeof optionsOrFallback === "string" ? optionsOrFallback : undefined;
        const raw = resolved ?? fallback ?? key;
        if (typeof optionsOrFallback !== "object" || optionsOrFallback === null)
          return raw;
        const options = optionsOrFallback as Record<string, unknown>;
        return raw.replace(
          /\{\{(\w+)\}\}/g,
          (_match: string, name: string): string => {
            const value = options[name];
            return typeof value === "string" || typeof value === "number"
              ? String(value)
              : "";
          },
        );
      },
    }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

// The row menu only offers "Select multiple" when a Drive token is present
// (DefaultMenuItems gates it on `driveItem && token`), so the bugfix tests pass
// a token — and this hook is stubbed to keep the on-demand Drive pagination
// from doing real network I/O.
vi.mock("../../../hooks/useDriveOnDemandFetch", () => ({
  useDriveOnDemandFetch: vi.fn(),
}));

vi.mock("../hooks/useSongCardMetadata", () => ({
  useSongCardMetadata: () => ({
    meta: {
      title: "",
      artist: null,
      duration: 0,
      durationEstimated: false,
      loaded: false,
    },
    coverUrl: null,
    clearCover: vi.fn(),
    retry: vi.fn(),
  }),
}));

const ROOT_ID = "root";

function makeFile(id: string, name: string): DriveFile {
  return {
    id,
    name,
    mimeType: "audio/mpeg",
    parentId: ROOT_ID,
    trashed: false,
    isFolder: false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default",
  };
}

// Names sort A, B, C while the ids sort c, a, b: every range assertion below
// would break if the range were computed over ids instead of the shown order.
async function seedThree(): Promise<void> {
  await db.files.bulkPut([
    makeFile("id-c", "A-track.mp3"),
    makeFile("id-a", "B-track.mp3"),
    makeFile("id-b", "C-track.mp3"),
  ]);
}

// Long enough for the reported bug's scenario: entry on row 1, Shift+click on
// row 5, leaving rows 6..9 outside the range.
const SIX_LETTERS = ["A", "B", "C", "D", "E", "F"] as const;

async function seedSix(): Promise<void> {
  await db.files.bulkPut(
    SIX_LETTERS.map((letter) =>
      makeFile(`id-${letter.toLowerCase()}`, `${letter}-track.mp3`),
    ),
  );
}

const baseProps = {
  activeTab: "My Drive" as const,
  isLoading: false,
  onOpenFolder: vi.fn(),
  onBack: vi.fn(),
  hasHistory: false,
  folderHistory: [] as { id: string; name: string }[],
  currentFolderName: "My Drive",
  onBreadcrumbClick: vi.fn(),
  token: null,
  currentFolderId: ROOT_ID,
  onRefresh: vi.fn(),
  currentTrack: null,
};

function rowAt(index: number): HTMLElement {
  const row = screen.getAllByRole("row")[index];
  if (!row) throw new Error(`missing row ${String(index)}`);
  return row;
}

/** The card itself (role=button div) inside a row — not the ⋯ trigger. */
function cardAt(index: number): HTMLElement {
  const [card] = within(rowAt(index)).getAllByRole("button");
  if (!card) throw new Error(`missing card in row ${String(index)}`);
  return card;
}

const selectedFlags = (): boolean[] =>
  screen
    .getAllByRole("row")
    .map((row) => row.getAttribute("aria-selected") === "true");

async function renderList(
  onPlay = vi.fn<(track: Track, contextQueue?: Track[]) => void>(),
): Promise<typeof onPlay> {
  await seedThree();
  render(<MainContent {...baseProps} onPlay={onPlay} />);
  await waitFor(() => {
    expect(screen.getAllByRole("row")).toHaveLength(3);
  });
  return onPlay;
}

async function renderSix(
  onPlay = vi.fn<(track: Track, contextQueue?: Track[]) => void>(),
): Promise<typeof onPlay> {
  await seedSix();
  // token: the row menu's "Select multiple" entry only exists for a Drive item
  // when a token is present (DefaultMenuItems); useDriveOnDemandFetch is mocked.
  render(<MainContent {...baseProps} token="tok" onPlay={onPlay} />);
  await waitFor(() => {
    expect(screen.getAllByRole("row")).toHaveLength(SIX_LETTERS.length);
  });
  return onPlay;
}

/**
 * The entry path the user actually took: right click a row → "Select multiple
 * items" in the row menu. Not a mouse click with modifiers, so it exercises
 * SongCard's MoreMenu → onEnableSelectionMode wiring end to end.
 */
function enterSelectionFromContextMenu(rowIndex: number): void {
  fireEvent.contextMenu(cardAt(rowIndex));
  const item = screen.getByRole("menuitem", {
    name: en.menu.select_multiple,
  });
  fireEvent.click(item);
}

describe("MainContent mouse selection (real explorer)", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    scrollToIndexSpy.mockClear();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_ID, name: "My Drive" }],
        listingError: false,
      });
      useAuthStore.setState({ userProfile: null });
    });
  });

  afterEach(async () => {
    cleanup();
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ userProfile: null });
    });
  });

  it("1. plain click outside selection mode still plays the track", async () => {
    const onPlay = await renderList();

    fireEvent.click(cardAt(1));

    expect(onPlay).toHaveBeenCalledTimes(1);
    // Row 1 shows B-track.mp3, whose Drive id is id-a.
    expect(onPlay.mock.calls[0]?.[0].id).toBe("id-a");
    expect(screen.queryByText(en.drive.select_all)).toBeNull();
  });

  it("2. Ctrl+click outside selection mode enters it with that row and does not play", async () => {
    const onPlay = await renderList();

    fireEvent.click(cardAt(1), { ctrlKey: true });

    expect(onPlay).not.toHaveBeenCalled();
    expect(screen.getByText(en.drive.select_all)).not.toBeNull();
    expect(selectedFlags()).toEqual([false, true, false]);
  });

  it("3. Shift+click outside selection mode enters it with that row and does not play", async () => {
    const onPlay = await renderList();

    fireEvent.click(cardAt(2), { shiftKey: true });

    expect(onPlay).not.toHaveBeenCalled();
    expect(selectedFlags()).toEqual([false, false, true]);
  });

  it("4. a plain click inside selection mode replaces the selection and does not play", async () => {
    const onPlay = await renderList();
    fireEvent.click(cardAt(0), { ctrlKey: true });

    fireEvent.click(cardAt(2));

    expect(onPlay).not.toHaveBeenCalled();
    expect(selectedFlags()).toEqual([false, false, true]);
  });

  it("5. Ctrl+click toggles a row on and off without playing", async () => {
    const onPlay = await renderList();

    fireEvent.click(cardAt(0), { ctrlKey: true });
    fireEvent.click(cardAt(1), { ctrlKey: true });
    expect(selectedFlags()).toEqual([true, true, false]);

    fireEvent.click(cardAt(0), { ctrlKey: true });
    expect(selectedFlags()).toEqual([false, true, false]);

    // The anchor moves to the row of the LAST Ctrl click (row 0) even when that
    // click DESELECTED it, so Shift+click on row 2 re-selects the whole 0..2
    // range — not just rows 1..2.
    fireEvent.click(cardAt(2), { shiftKey: true });
    expect(selectedFlags()).toEqual([true, true, true]);
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("6/7. Shift ranges follow the shown order and recompute from the same anchor", async () => {
    await renderList();

    fireEvent.click(cardAt(0), { ctrlKey: true }); // anchor row 0
    fireEvent.click(cardAt(2), { shiftKey: true });
    expect(selectedFlags()).toEqual([true, true, true]);

    fireEvent.click(cardAt(1), { shiftKey: true });
    expect(selectedFlags()).toEqual([true, true, false]);
  });

  it("8. a backwards Shift+click builds the range from the anchor downwards", async () => {
    await renderList();

    fireEvent.click(cardAt(2), { ctrlKey: true }); // anchor row 2
    fireEvent.click(cardAt(0), { shiftKey: true });

    expect(selectedFlags()).toEqual([true, true, true]);
  });

  it("9. Ctrl+Shift+click adds the range without dropping the rows already chosen", async () => {
    await renderList();

    fireEvent.click(cardAt(0), { ctrlKey: true });
    fireEvent.click(cardAt(1), { ctrlKey: true });
    fireEvent.click(cardAt(2), { ctrlKey: true });
    fireEvent.click(cardAt(0), { ctrlKey: true }); // re-anchor at row 0
    // Un-select the middle row so the union below is observable.
    fireEvent.click(cardAt(1), { ctrlKey: true });
    fireEvent.click(cardAt(0), { ctrlKey: true }); // re-anchor at row 0 again
    expect(selectedFlags()).toEqual([true, false, true]);

    fireEvent.click(cardAt(1), { ctrlKey: true, shiftKey: true });

    expect(selectedFlags()).toEqual([true, true, true]);
  });

  it("14. Shift+mousedown prevents the text selection but keeps the click working", async () => {
    const onPlay = await renderList();

    const notCancelled = fireEvent.mouseDown(cardAt(0), { shiftKey: true });
    // fireEvent returns false when the handler called preventDefault().
    expect(notCancelled).toBe(false);

    fireEvent.click(cardAt(0), { shiftKey: true });
    expect(selectedFlags()).toEqual([true, false, false]);
    expect(onPlay).not.toHaveBeenCalled();

    // A plain mousedown is untouched (no preventDefault).
    expect(fireEvent.mouseDown(cardAt(1))).toBe(true);
  });

  it("15. keyboard Enter/Space inside selection mode still TOGGLES the row", async () => {
    await renderList();
    fireEvent.click(cardAt(0), { ctrlKey: true });
    expect(selectedFlags()).toEqual([true, false, false]);

    const grid = screen.getByRole("grid");
    fireEvent.focus(grid);
    fireEvent.keyDown(grid, { key: "Home" });
    fireEvent.keyDown(grid, { key: "Enter" });

    // Toggled OFF (not reduced to a single selection elsewhere).
    expect(selectedFlags()).toEqual([false, false, false]);

    fireEvent.keyDown(grid, { key: " " });
    expect(selectedFlags()).toEqual([true, false, false]);
  });

  it("16. right click opens the context menu without touching the selection", async () => {
    await renderList();

    fireEvent.contextMenu(cardAt(1));

    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(selectedFlags()).toEqual([false, false, false]);
    expect(screen.queryByText(en.drive.select_all)).toBeNull();
  });

  it("18. ARIA stays exactly as today: aria-multiselectable only in selection mode", async () => {
    await renderList();
    const grid = screen.getByRole("grid");

    expect(grid.getAttribute("aria-multiselectable")).toBeNull();
    expect(selectedFlags()).toEqual([false, false, false]);

    fireEvent.click(cardAt(0), { ctrlKey: true });

    expect(screen.getByRole("grid").getAttribute("aria-multiselectable")).toBe(
      "true",
    );
    const rows = screen.getAllByRole("row");
    expect(rows.map((row) => row.getAttribute("aria-selected"))).toEqual([
      "true",
      "false",
      "false",
    ]);
  });

  it("17. Ctrl+click on the last selected row empties the selection but keeps the mode", async () => {
    await renderList();

    fireEvent.click(cardAt(1), { ctrlKey: true });
    fireEvent.click(cardAt(1), { ctrlKey: true });

    expect(selectedFlags()).toEqual([false, false, false]);
    // Still in selection mode: the toolbar (and the X) are still there.
    expect(screen.getByText(en.drive.select_all)).not.toBeNull();
  });

  it("12f. Escape and the toolbar X leave selection mode instead of deselecting", async () => {
    await renderList();
    fireEvent.click(cardAt(0), { ctrlKey: true });
    expect(selectedFlags()).toEqual([true, false, false]);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(selectedFlags()).toEqual([false, false, false]);
    expect(screen.queryByText(en.drive.select_all)).toBeNull();

    // A fresh Shift+click starts a NEW single selection (no stale anchor).
    fireEvent.click(cardAt(2), { shiftKey: true });
    expect(selectedFlags()).toEqual([false, false, true]);

    fireEvent.click(
      screen.getByRole("button", { name: en.common.exit_selection }),
    );
    expect(selectedFlags()).toEqual([false, false, false]);
    expect(screen.queryByText(en.drive.select_all)).toBeNull();
  });

  it("13. header select-all picks every displayed row; unselect-all clears it", async () => {
    await renderList();

    fireEvent.click(cardAt(0), { ctrlKey: true });
    fireEvent.click(screen.getByText(en.drive.select_all));

    expect(selectedFlags()).toEqual([true, true, true]);
    expect(screen.getByText(en.queue.unselect_all)).not.toBeNull();

    fireEvent.click(screen.getByText(en.queue.unselect_all));
    expect(selectedFlags()).toEqual([false, false, false]);
  });
});

describe("context-menu selection entry anchors the range (reported bug)", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_ID, name: "My Drive" }],
        listingError: false,
      });
      useAuthStore.setState({ userProfile: null });
    });
  });

  afterEach(async () => {
    cleanup();
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ userProfile: null });
    });
  });

  it("23. right click → Select multiple items → Shift+click 5 selects the 1..5 range", async () => {
    const onPlay = await renderSix();

    enterSelectionFromContextMenu(0);

    // Entry state the user saw: exactly one row + the toolbar count.
    expect(selectedFlags()).toEqual([true, false, false, false, false, false]);
    expect(
      screen.getByText(en.drive.items_selected.replace("{{count}}", "1")),
    ).not.toBeNull();
    expect(onPlay).not.toHaveBeenCalled();

    fireEvent.click(cardAt(4), { shiftKey: true });

    expect(selectedFlags()).toEqual([true, true, true, true, true, false]);
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("24. entry → Shift+click UPWARDS selects the range from the entry row", async () => {
    await renderSix();

    enterSelectionFromContextMenu(4);
    fireEvent.click(cardAt(0), { shiftKey: true });

    expect(selectedFlags()).toEqual([true, true, true, true, true, false]);
  });

  it("25. entry → Ctrl+Shift+click unions the range with what was already selected", async () => {
    await renderSix();

    enterSelectionFromContextMenu(0);
    // Add row 6 (index 5): the anchor follows the Ctrl click to it.
    fireEvent.click(cardAt(5), { ctrlKey: true });
    expect(selectedFlags()).toEqual([true, false, false, false, false, true]);

    // Ctrl+Shift extends the range back to index 2 WITHOUT dropping row 0/6.
    fireEvent.click(cardAt(2), { ctrlKey: true, shiftKey: true });

    expect(selectedFlags()).toEqual([true, false, true, true, true, true]);
  });

  it("26. after an entry + Shift range, a plain click re-anchors for the next Shift", async () => {
    await renderSix();

    enterSelectionFromContextMenu(0);
    fireEvent.click(cardAt(4), { shiftKey: true });
    expect(selectedFlags()).toEqual([true, true, true, true, true, false]);

    // Plain click inside selection mode = single select + new anchor on row 6.
    fireEvent.click(cardAt(5));
    expect(selectedFlags()).toEqual([false, false, false, false, false, true]);

    fireEvent.click(cardAt(3), { shiftKey: true });

    // Range recomputed from the NEW anchor (index 5) down to index 3.
    expect(selectedFlags()).toEqual([false, false, false, true, true, true]);
  });
});
