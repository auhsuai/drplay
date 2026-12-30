// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaylistView } from "./PlaylistView";
import en from "../../locales/en/translation.json";
import { TRACK_2, TRACK_3, TRACK_4, TRACK_5, FIVE_TRACK_PLAYLIST, rowEl } from "./testUtils";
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
  // Stable identity, like the real react-i18next (useTranslation returns a
  // memoized t): PlaylistView's loadPlaylist useCallback depends on t, so a
  // per-render t here would re-run the load effect after every state update
  // and clobber optimistic updates with the fixture.
  const t = (key: string): string => resolveKey(key) ?? key;
  return {
    // Reached transitively through MoreMenu -> pins -> syncSettings -> i18n
    // when the real i18n module initializes; mirrors QueuePanel.test.
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({ t }),
  };
});

vi.mock("lucide-react", () => {
  const icons = [
    // PlaylistView row/header icons
    "Music",
    "Play",
    "X",
    "Trash2",
    "Camera",
    // Shared MoreMenu chrome + PlaylistMenuItems
    "Ellipsis",
    "LoaderCircle",
    "SquareCheckBig",
    "MapPin",
    "ListX",
    // Copy-link row (CopyLinkMenuItem).
    "Link",
    // Queue selection building blocks
    "Check",
    "Square",
    // DownloadToast icons (MoreMenu → DownloadToast).
    "CircleAlert",
    "Info",
    // Arrange mode drag handle
    "GripVertical",
    // Telegram track menu download action
    "Download",
    "Copy",
    "SkipForward",
    "Pin",
    "PinOff",
    // DriveToTelegramDialog icons (MoreMenu -> Telegram dialog).
    "Bookmark",
    "Megaphone",
    "MessageCircle",
    "Users",
  ];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

const mocks = vi.hoisted(() => ({
  getPlaylistById: vi.fn(),
  removeTrackFromPlaylist: vi.fn(),
  removeTracksFromPlaylist: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  deletePlaylist: vi.fn(),
  updatePlaylist: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
}));

vi.mock("../../utils/playlists", () => ({
  getPlaylistById: mocks.getPlaylistById,
  removeTrackFromPlaylist: mocks.removeTrackFromPlaylist,
  removeTracksFromPlaylist: mocks.removeTracksFromPlaylist,
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
  deletePlaylist: mocks.deletePlaylist,
  updatePlaylist: mocks.updatePlaylist,
}));
// Real MoreMenu (playlist variant) pulls the move/delete/download hooks; stub
// their Drive/Dexie edges the same way MoreMenu.test does.
vi.mock("../../utils/driveApi", () => ({
  deleteFile: vi.fn(),
  moveFile: vi.fn(),
}));
vi.mock("../../db/db", () => ({
  db: { files: { delete: vi.fn(), update: vi.fn() } },
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
// Marker only (no role="dialog"): lets a test prove the PlaylistView
// isCropperOpen guard independently of the DOM overlay selector.
vi.mock("../components/ImageCropperModal", () => ({
  ImageCropperModal: () => <div data-testid="image-cropper-modal" />,
}));
// Optional render-window cap so a test can simulate virtualization (fewer DOM
// rows than items); Infinity renders everything like before (QueuePanel.test
// convention).
const virtualRenderLimit = vi.hoisted(() => ({
  count: Number.POSITIVE_INFINITY,
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from(
        { length: Math.min(count, virtualRenderLimit.count) },
        (_, i) => ({
          index: i,
          key: i,
          // Mirrors PLAYLIST_ROW_HEIGHT: h-10 (40) + pt-2 (8) + pb-3 (12).
          size: 60,
          start: i * 60,
        }),
      ),
    getTotalSize: () => count * 60,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
  })),
}));
// Slice 3 — Windows File Explorer gesture model wired into the playlist rows:
// plain = one row, Ctrl = toggle one, Shift = range from the anchor, Ctrl+Shift
// = add that range. The anchor is the row the last plain / Ctrl click landed on
// and it is also set by every other path that selects an item first.
describe("PlaylistView Explorer Shift/Ctrl selection", () => {
  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.removeTracksFromPlaylist.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function checkbox(title: string): HTMLInputElement {
    return screen.getByRole<HTMLInputElement>("checkbox", { name: title });
  }

  function checkedTitles(): string[] {
    return ["Track 1", "Track 2", "Track 3", "Track 4", "Track 5"].filter(
      (title) => checkbox(title).checked,
    );
  }

  function clickRow(
    title: string,
    init: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {},
  ): void {
    fireEvent.click(screen.getByText(title), init);
  }

  async function openMenu(title: string): Promise<HTMLElement> {
    await screen.findByText(title);
    fireEvent.contextMenu(screen.getByText(title), {
      clientX: 10,
      clientY: 20,
    });
    return screen.getByRole("menu");
  }

  // Entry path #1: the row menu's "Select multiple items" — it enters
  // selection mode with the clicked row already selected.
  async function enterViaRowMenu(title: string): Promise<void> {
    const menu = await openMenu(title);
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );
  }

  async function renderFive(): Promise<{ onPlay: ReturnType<typeof vi.fn> }> {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    const onPlay = vi.fn();
    render(<PlaylistView playlistId="pl-1" onPlay={onPlay} />);
    await screen.findByText("Track 1");
    return { onPlay };
  }

  it("outside selection mode a plain click still plays the row", async () => {
    const { onPlay } = await renderFive();

    clickRow("Track 2");

    expect(onPlay).toHaveBeenCalledWith(TRACK_2, FIVE_TRACK_PLAYLIST.tracks);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("outside selection mode Ctrl+click enters selection mode with only that row and does not play", async () => {
    const { onPlay } = await renderFive();

    clickRow("Track 2", { ctrlKey: true });

    expect(onPlay).not.toHaveBeenCalled();
    expect(checkedTitles()).toEqual(["Track 2"]);
    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
  });

  it("outside selection mode Shift+click enters selection mode with only that row and does not play", async () => {
    const { onPlay } = await renderFive();

    clickRow("Track 3", { shiftKey: true });

    expect(onPlay).not.toHaveBeenCalled();
    expect(checkedTitles()).toEqual(["Track 3"]);
  });

  it("inside selection mode a plain click replaces the selection with that row", async () => {
    await renderFive();
    await enterViaRowMenu("Track 1");

    clickRow("Track 3");

    expect(checkedTitles()).toEqual(["Track 3"]);
  });

  it("inside selection mode Ctrl+click toggles one row and keeps the others", async () => {
    await renderFive();
    await enterViaRowMenu("Track 1");

    clickRow("Track 3", { ctrlKey: true });
    expect(checkedTitles()).toEqual(["Track 1", "Track 3"]);

    clickRow("Track 3", { ctrlKey: true });
    expect(checkedTitles()).toEqual(["Track 1"]);
  });

  it("Shift+click selects the forward range from the anchor and a second Shift recomputes from the same anchor", async () => {
    await renderFive();
    await enterViaRowMenu("Track 1");

    clickRow("Track 4", { shiftKey: true });
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
    ]);

    // Anchor stayed on Track 1: the range is recomputed, not extended.
    clickRow("Track 2", { shiftKey: true });
    expect(checkedTitles()).toEqual(["Track 1", "Track 2"]);
  });

  it("Shift+click selects a backward range when the anchor is below the clicked row", async () => {
    await renderFive();
    await enterViaRowMenu("Track 4");

    clickRow("Track 2", { shiftKey: true });

    expect(checkedTitles()).toEqual(["Track 2", "Track 3", "Track 4"]);
  });

  it("Ctrl+Shift+click adds the range and keeps rows outside it selected", async () => {
    await renderFive();
    await enterViaRowMenu("Track 3");
    clickRow("Track 4", { shiftKey: true }); // {3,4}, anchor 3
    clickRow("Track 1", { ctrlKey: true }); // {1,3,4}, anchor 1

    clickRow("Track 2", { ctrlKey: true, shiftKey: true });

    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
    ]);
    expect(checkbox("Track 5").checked).toBe(false);
  });

  it("Shift+click with a stale anchor (row gone after reload) behaves like a plain click", async () => {
    await renderFive();
    await enterViaRowMenu("Track 1");

    mocks.getPlaylistById.mockResolvedValue({
      ...FIVE_TRACK_PLAYLIST,
      tracks: [TRACK_2, TRACK_3, TRACK_4, TRACK_5],
    });
    act(() => {
      window.dispatchEvent(new CustomEvent("playlists-updated"));
    });
    await waitFor(() => {
      expect(screen.queryByText("Track 1")).toBeNull();
    });

    clickRow("Track 3", { shiftKey: true });

    expect(checkbox("Track 3").checked).toBe(true);
    expect(checkbox("Track 2").checked).toBe(false);
    expect(checkbox("Track 4").checked).toBe(false);
  });

  it("Shift+mousedown cancels the text selection default while the click still lands", async () => {
    await renderFive();
    await enterViaRowMenu("Track 1");

    const notCancelled = fireEvent.mouseDown(rowEl("Track 3"), {
      shiftKey: true,
    });
    expect(notCancelled).toBe(false);

    // A plain mousedown is untouched.
    expect(fireEvent.mouseDown(rowEl("Track 3"))).toBe(true);
  });

  // Bug regression: entering selection mode through a path that ALREADY
  // selects a row must anchor on it, or the very next Shift+click degrades to
  // a single selection.
  it("entry via the row menu anchors the selected row: Shift+click then spans A..E", async () => {
    await renderFive();
    await enterViaRowMenu("Track 1"); // A selected through the menu path

    clickRow("Track 5", { shiftKey: true }); // E

    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
  });

  it("entry via the header Select button + checkbox anchors the ticked row: Shift+click spans A..E", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(checkedTitles()).toEqual([]);

    fireEvent.click(checkbox("Track 1")); // A
    clickRow("Track 5", { shiftKey: true }); // E

    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
  });

  it("keyboard Enter still toggles the focused row inside selection mode", async () => {
    await renderFive();
    await enterViaRowMenu("Track 1");

    fireEvent.keyDown(rowEl("Track 3"), { key: "Enter" });
    expect(checkedTitles()).toEqual(["Track 1", "Track 3"]);

    fireEvent.keyDown(rowEl("Track 3"), { key: " " });
    expect(checkedTitles()).toEqual(["Track 1"]);
  });
});