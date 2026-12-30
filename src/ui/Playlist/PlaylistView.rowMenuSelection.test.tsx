// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaylistView } from "./PlaylistView";
import en from "../../locales/en/translation.json";
import { TRACK, TRACK_2, TRACK_3, FULL_PLAYLIST, TWO_TRACK_PLAYLIST, THREE_TRACK_PLAYLIST, FIVE_TRACK_PLAYLIST, renderView } from "./testUtils";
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
describe("PlaylistView playlist row menu + selection mode", () => {
  beforeEach(() => {
    // The real MoreMenu's playlists hook loads on open; feed it an empty list.
    mocks.getPlaylists.mockResolvedValue([]);
    // Success path default: the view clears the selection when the batch
    // write reports success (removeTracksFromPlaylist -> boolean).
    mocks.removeTracksFromPlaylist.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function renderWithPlay() {
    const onPlay = vi.fn();
    render(<PlaylistView playlistId="pl-1" onPlay={onPlay} />);
    return { onPlay };
  }

  async function openRowMenu(title: string): Promise<HTMLElement> {
    await screen.findByText(title);
    fireEvent.contextMenu(screen.getByText(title), {
      clientX: 12,
      clientY: 34,
    });
    return screen.getByRole("menu");
  }

  function rowButton(title: string): HTMLElement {
    const row = screen.getByText(title).closest("div[role='button']");
    if (row === null) throw new Error(`expected row button for ${title}`);
    return row as HTMLElement;
  }

  it("right-click opens the playlist menu (4 items) and does not dispatch locate-file", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    const locateSpy = vi.fn();
    window.addEventListener("locate-file", locateSpy);
    renderView();

    const menu = await openRowMenu("Track 1");

    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((b) => b.textContent?.trim()),
    ).toEqual([
      "Select multiple items",
      "Show file location",
      "Copy link",
      "Remove from playlist",
    ]);
    expect(
      within(menu).queryByRole("menuitem", { name: "Add to playlist" }),
    ).toBeNull();
    expect(locateSpy).not.toHaveBeenCalled();
    window.removeEventListener("locate-file", locateSpy);
  });

  it("Show file location dispatches locate-file with the row track detail and closes the menu", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    const locateSpy = vi.fn();
    window.addEventListener("locate-file", locateSpy);
    renderView();
    const menu = await openRowMenu("Track 1");

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Show file location" }),
    );

    expect(locateSpy).toHaveBeenCalledTimes(1);
    const firstCall = locateSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected locate-file event");
    const detail = (
      firstCall[0] as CustomEvent<{
        fileId: string;
        parentId: string;
        parentName: string;
      }>
    ).detail;
    expect(detail).toEqual({
      fileId: "t1",
      parentId: "parent-1",
      parentName: "Folder One",
    });
    expect(screen.queryByRole("menu")).toBeNull();
    window.removeEventListener("locate-file", locateSpy);
  });

  it("Remove from playlist removes only from the playlist (no delete/update call)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    const menu = await openRowMenu("Track 1");

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Remove from playlist" }),
    );

    await waitFor(() => {
      expect(mocks.removeTrackFromPlaylist).toHaveBeenCalledWith("pl-1", "t1");
    });
    expect(mocks.removeTracksFromPlaylist).not.toHaveBeenCalled();
    expect(mocks.deletePlaylist).not.toHaveBeenCalled();
    expect(mocks.updatePlaylist).not.toHaveBeenCalled();
  });

  it("right-clicking another row moves the menu to that row", async () => {
    mocks.getPlaylistById.mockResolvedValue(TWO_TRACK_PLAYLIST);
    renderView();
    await openRowMenu("Track 1");

    fireEvent.contextMenu(screen.getByText("Track 2"), {
      clientX: 30,
      clientY: 40,
    });
    expect(screen.getAllByRole("menu")).toHaveLength(1);

    fireEvent.click(
      within(screen.getByRole("menu")).getByRole("menuitem", {
        name: "Remove from playlist",
      }),
    );

    await waitFor(() => {
      expect(mocks.removeTrackFromPlaylist).toHaveBeenCalledWith("pl-1", "t2");
    });
  });

  it("Select multiple items enters selection mode with the row checked; a plain row click selects only that row without playing", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    const { onPlay } = renderWithPlay();
    const menu = await openRowMenu("Track 1");

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );

    const checkbox = screen.getByRole("checkbox", { name: "Track 1" });
    expect(checkbox).toBeChecked();
    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    // The header play-all button is replaced by the selection toolbar.
    expect(document.querySelector("button.w-14.h-14")).toBeNull();
    // Per-row single actions are hidden while selecting.
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();

    // Windows File Explorer semantics: a plain click replaces the selection
    // with the clicked row (Ctrl is the toggle gesture).
    fireEvent.click(screen.getByText("Track 2"));

    expect(onPlay).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "Track 2" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Track 1" })).not.toBeChecked();
  });

  it("right-click while selection mode is active does not open the menu", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    const menu = await openRowMenu("Track 1");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );

    fireEvent.contextMenu(screen.getByText("Track 1"), {
      clientX: 5,
      clientY: 6,
    });

    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("Enter/Space on the row plays in normal mode and toggles selection in selection mode", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    const { onPlay } = renderWithPlay();
    await screen.findByText("Track 1");

    fireEvent.keyDown(rowButton("Track 1"), { key: "Enter" });
    expect(onPlay).toHaveBeenCalledWith(TRACK, [TRACK]);

    const menu = await openRowMenu("Track 1");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );
    onPlay.mockClear();

    fireEvent.keyDown(rowButton("Track 1"), { key: "Enter" });
    expect(onPlay).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "Track 1" })).not.toBeChecked();

    fireEvent.keyDown(rowButton("Track 1"), { key: " " });
    expect(onPlay).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "Track 1" })).toBeChecked();
  });

  it("bulk Remove selected deletes every selected id once and exits selection when all rows go", async () => {
    mocks.getPlaylistById.mockResolvedValue(TWO_TRACK_PLAYLIST);
    renderView();
    const menu = await openRowMenu("Track 2");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );
    // Ctrl+click adds the second row (a plain click would replace now).
    fireEvent.click(screen.getByText("Track 1"), { ctrlKey: true });

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    await waitFor(() => {
      expect(mocks.removeTracksFromPlaylist).toHaveBeenCalledTimes(1);
    });
    expect(mocks.removeTracksFromPlaylist).toHaveBeenCalledWith("pl-1", [
      "t2",
      "t1",
    ]);
    await waitFor(() => {
      expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    });
    // The play-all button returns once selection mode exits.
    expect(document.querySelector("button.w-14.h-14")).not.toBeNull();
  });

  it("bulk Remove selected keeps selection mode with an empty selection when rows remain", async () => {
    mocks.getPlaylistById.mockResolvedValue(TWO_TRACK_PLAYLIST);
    renderView();
    const menu = await openRowMenu("Track 1");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    await waitFor(() => {
      expect(mocks.removeTracksFromPlaylist).toHaveBeenCalledWith("pl-1", [
        "t1",
      ]);
    });
    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    expect(screen.getByRole("checkbox", { name: "Track 1" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Track 2" })).not.toBeChecked();
  });

  it("select all toggles every row and unselect all clears them", async () => {
    mocks.getPlaylistById.mockResolvedValue(TWO_TRACK_PLAYLIST);
    renderView();
    const menu = await openRowMenu("Track 1");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Select all" }));

    expect(screen.getByRole("checkbox", { name: "Track 1" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Track 2" })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Unselect all" }));

    expect(screen.getByRole("checkbox", { name: "Track 1" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Track 2" })).not.toBeChecked();
  });

  it("Exit selection leaves the mode, clears the selection and restores the play-all button", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    const menu = await openRowMenu("Track 1");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Exit selection" }));

    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Track 1" })).toBeNull();
    expect(document.querySelector("button.w-14.h-14")).not.toBeNull();
    expect(screen.getByRole("button", { name: "More actions" })).not.toBeNull();
  });

  it("header Select button enters selection mode with an empty selection (Remove disabled)", async () => {
    mocks.getPlaylistById.mockResolvedValue(TWO_TRACK_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    fireEvent.click(screen.getByRole("button", { name: "Select" }));

    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    expect(screen.getByRole("checkbox", { name: "Track 1" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Track 2" })).not.toBeChecked();
    expect(screen.getByTestId("queue-remove-selected")).toBeDisabled();
    // The normal-mode controls (play-all + Select entry) are replaced.
    expect(document.querySelector("button.w-14.h-14")).toBeNull();
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  });

  it("selection toolbar shows the playlist-scoped Remove from playlist label", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));

    expect(screen.getByTestId("queue-remove-selected").textContent).toContain(
      "Remove from playlist",
    );
  });

  it("failed bulk remove keeps selection mode and the selection for retry", async () => {
    mocks.getPlaylistById.mockResolvedValue(TWO_TRACK_PLAYLIST);
    mocks.removeTracksFromPlaylist.mockResolvedValue(false);
    renderView();
    await screen.findByText("Track 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Track 1" }));

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    await waitFor(() => {
      expect(mocks.removeTracksFromPlaylist).toHaveBeenCalledWith("pl-1", [
        "t1",
      ]);
    });
    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    expect(screen.getByRole("checkbox", { name: "Track 1" })).toBeChecked();
  });

  it("removing every selected row ends in the valid empty state after the reload", async () => {
    mocks.getPlaylistById.mockResolvedValue(TWO_TRACK_PLAYLIST);
    mocks.removeTracksFromPlaylist.mockImplementation(() => {
      mocks.getPlaylistById.mockResolvedValue({
        ...TWO_TRACK_PLAYLIST,
        tracks: [],
      });
      act(() => {
        window.dispatchEvent(new CustomEvent("playlists-updated"));
      });
      return Promise.resolve(true);
    });
    renderView();
    await screen.findByText("Track 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    await waitFor(() => {
      expect(screen.getByText("This playlist is empty")).not.toBeNull();
    });
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByText("Track 1")).toBeNull();
  });

  it("removing a subset keeps the remaining rows in their original order", async () => {
    mocks.getPlaylistById.mockResolvedValue(THREE_TRACK_PLAYLIST);
    mocks.removeTracksFromPlaylist.mockImplementation(() => {
      mocks.getPlaylistById.mockResolvedValue({
        ...THREE_TRACK_PLAYLIST,
        tracks: [TRACK_2, TRACK_3],
      });
      act(() => {
        window.dispatchEvent(new CustomEvent("playlists-updated"));
      });
      return Promise.resolve(true);
    });
    renderView();
    await screen.findByText("Track 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Track 1" }));

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    await waitFor(() => {
      expect(screen.queryByText("Track 1")).toBeNull();
    });
    const titles = [...document.querySelectorAll("h4")].map(
      (el) => el.textContent,
    );
    expect(titles).toEqual(["Track 2", "Track 3"]);
    expect(screen.getByRole("checkbox", { name: "Track 2" })).not.toBeChecked();
  });

  it("normal mode no longer renders the hover remove (X) button; removal is menu-only", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    expect(screen.queryByTitle("Remove from playlist")).toBeNull();
    expect(mocks.removeTrackFromPlaylist).not.toHaveBeenCalled();
  });
});