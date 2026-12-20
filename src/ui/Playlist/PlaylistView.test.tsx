// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVirtualizer } from "@tanstack/react-virtual";
import { PlaylistView } from "./PlaylistView";
import { PLAYLIST_ROW_HEIGHT } from "./arrangeReorder";
import { DEBUG_EVENTS } from "../debug/debugEvents";
import en from "../../locales/en/translation.json";
import type { Playlist } from "../../utils/playlists";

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

const TRACK = {
  id: "t1",
  title: "Track 1",
  artist: "Artist 1",
  streamUrl: "https://example.com/t1.mp3",
  parentId: "parent-1",
  parentName: "Folder One",
};

const TRACK_2 = {
  id: "t2",
  title: "Track 2",
  artist: "Artist 2",
  streamUrl: "https://example.com/t2.mp3",
  parentId: "parent-2",
  parentName: "Folder Two",
};

const TRACK_3 = {
  id: "t3",
  title: "Track 3",
  artist: "Artist 3",
  streamUrl: "https://example.com/t3.mp3",
  parentId: "parent-3",
  parentName: "Folder Three",
};

const TRACK_4 = {
  id: "t4",
  title: "Track 4",
  artist: "Artist 4",
  streamUrl: "https://example.com/t4.mp3",
  parentId: "parent-4",
  parentName: "Folder Four",
};

const TRACK_5 = {
  id: "t5",
  title: "Track 5",
  artist: "Artist 5",
  streamUrl: "https://example.com/t5.mp3",
  parentId: "parent-5",
  parentName: "Folder Five",
};

const FULL_PLAYLIST: Playlist = {
  id: "pl-1",
  userEmail: "u@example.com",
  name: "My Mix",
  createdAt: 1000,
  tracks: [TRACK],
};

const TWO_TRACK_PLAYLIST: Playlist = {
  ...FULL_PLAYLIST,
  tracks: [TRACK, TRACK_2],
};

const THREE_TRACK_PLAYLIST: Playlist = {
  ...FULL_PLAYLIST,
  tracks: [TRACK, TRACK_2, TRACK_3],
};

const FIVE_TRACK_PLAYLIST: Playlist = {
  ...FULL_PLAYLIST,
  tracks: [TRACK, TRACK_2, TRACK_3, TRACK_4, TRACK_5],
};

function dispatchPlaylistEmpty() {
  act(() => {
    window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.PLAYLIST_EMPTY));
  });
}

function renderView(playlistId = "pl-1") {
  return render(<PlaylistView playlistId={playlistId} onPlay={vi.fn()} />);
}

/** The row's own element (role="button" wrapper around the title). */
function rowEl(title: string): HTMLElement {
  const row = screen.getByText(title).closest("div[role='button']");
  if (row === null) throw new Error(`expected row button for ${title}`);
  return row as HTMLElement;
}

/** estimateSize of the options the component last handed to useVirtualizer. */
function lastEstimateSize(): number | undefined {
  const calls = vi.mocked(useVirtualizer).mock.calls;
  const last = calls[calls.length - 1];
  return last?.[0].estimateSize(0);
}

describe("PlaylistView debug empty trigger", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders the loaded track list before the debug trigger", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    expect(await screen.findByText("Track 1")).not.toBeNull();
    expect(screen.queryByText("This playlist is empty")).toBeNull();
  });

  it("dispatches PLAYLIST_EMPTY -> empty state replaces the loaded track list", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    dispatchPlaylistEmpty();

    expect(screen.getByText("This playlist is empty")).not.toBeNull();
    expect(screen.getByText("Items you add will show up here.")).not.toBeNull();
    expect(screen.queryByText("Track 1")).toBeNull();
  });

  it("dispatches PLAYLIST_EMPTY while the playlist is still null (load pending/failed) -> fake empty playlist renders, no crash", async () => {
    mocks.getPlaylistById.mockResolvedValue(null);
    renderView("pl-pending");
    // Wait for the load to settle: with null the view renders nothing.
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText("This playlist is empty")).toBeNull();

    dispatchPlaylistEmpty();

    expect(screen.getByText("This playlist is empty")).not.toBeNull();
    expect(screen.getByText("pl-pending")).not.toBeNull();
  });

  it("unmount -> dispatching PLAYLIST_EMPTY is a no-op (listener cleaned up)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    const { unmount } = renderView();
    await screen.findByText("Track 1");

    unmount();
    expect(() => {
      dispatchPlaylistEmpty();
    }).not.toThrow();
  });
});

describe("PlaylistView header + row semantics (P2-13a-3/-4/-9)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("row hiển thị artist thật của track thay vì unknown_artist hardcode (P2-13a-3)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();

    expect(await screen.findByText("Artist 1")).not.toBeNull();
    expect(screen.queryByText("Unknown Artist")).toBeNull();
  });

  it("artist rỗng → fallback unknown_artist (P2-13a-3)", async () => {
    mocks.getPlaylistById.mockResolvedValue({
      ...FULL_PLAYLIST,
      tracks: [{ ...TRACK, artist: "" }],
    });
    renderView();

    expect(await screen.findByText("Unknown artist")).not.toBeNull();
  });

  it("nút Play header truyền cả playlist làm context queue (P2-13a-4)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    const onPlay = vi.fn();
    render(<PlaylistView playlistId="pl-1" onPlay={onPlay} />);
    await screen.findByText("Track 1");

    // The header play button is the only <button> carrying bg-brand-primary
    // (the cover is a div[role=button], the row remove button is opacity-0).
    const playButton = document.querySelector("button.bg-brand-primary");
    expect(playButton).not.toBeNull();
    fireEvent.click(playButton as HTMLButtonElement);

    expect(onPlay).toHaveBeenCalledWith(TRACK, [TRACK]);
  });

  it("header không còn nút Delete — xoá playlist chỉ qua sidebar ⋯ menu", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();

    await screen.findByText("Track 1");
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("playlist null sau khi load settle → hiện thông điệp load_error thay vì trắng (P2-13a-9)", async () => {
    mocks.getPlaylistById.mockResolvedValue(null);
    renderView("pl-missing");

    expect(
      await screen.findByText("Couldn't load playlist. Try again."),
    ).not.toBeNull();
  });

  it("đang load (chưa settle) → KHÔNG hiện thông điệp (không flash) (P2-13a-9)", () => {
    mocks.getPlaylistById.mockImplementation(() => new Promise(() => {}));
    renderView("pl-pending");

    expect(screen.queryByText("Couldn't load playlist. Try again.")).toBeNull();
  });
});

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

// P2-13a-7: the row ⋯ control is hidden until hover; keyboard focus must
// reveal it (focus-within:), otherwise focus is invisible.
describe("PlaylistView hover-reveal row menu control (P2-13a-7)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("reveals the ⋯ row control when it receives focus", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    const trigger = screen.getByRole("button", { name: "More actions" });
    const reveal = trigger.closest('[class*="focus-within:opacity-100"]');
    expect(reveal).not.toBeNull();
    expect(reveal?.className).toContain("opacity-0");
  });
});

// Phase 4 — Arrange mode: group drag reorder. Pointer-based (no native DnD
// API): pointerdown on a selected row, threshold move, pointerup commits.
// jsdom's getBoundingClientRect is all zeros, so pointer clientY maps 1:1 to
// the list content Y used by the pure math in arrangeReorder.ts.
describe("PlaylistView arrange mode + group drag reorder (Phase 4)", () => {
  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    // updatePlaylist resolves the updated playlist on success, null on failure.
    mocks.updatePlaylist.mockResolvedValue(FIVE_TRACK_PLAYLIST);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function rowButton(title: string): HTMLElement {
    const row = screen.getByText(title).closest("div[role='button']");
    if (row === null) throw new Error(`expected row button for ${title}`);
    return row as HTMLElement;
  }

  function renderedTitles(): (string | null)[] {
    return [...document.querySelectorAll("h4")].map((el) => el.textContent);
  }

  function dragRow(title: string, toY: number): void {
    const row = rowButton(title);
    fireEvent.pointerDown(row, { pointerId: 1, button: 0, clientY: 100 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: toY });
    fireEvent.pointerUp(window, { pointerId: 1, clientY: toY });
  }

  async function enterArrange(...selectTitles: string[]): Promise<void> {
    await screen.findByText("Track 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    for (const title of selectTitles) {
      fireEvent.click(screen.getByRole("checkbox", { name: title }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Arrange" }));
  }

  it("Arrange disabled khi 0 selected; enabled khi có selection; 0 selected không vào được arrange mode (Case 8)", async () => {
    mocks.getPlaylistById.mockResolvedValue(TWO_TRACK_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));

    const arrange = screen.getByRole("button", { name: "Arrange" });
    expect(arrange).toBeDisabled();
    fireEvent.click(arrange);
    expect(screen.queryByText("Reorder items")).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Track 1" }));
    expect(screen.getByRole("button", { name: "Arrange" })).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Arrange" }));
    expect(screen.getByText("Reorder items")).not.toBeNull();
    expect(screen.getByTestId("playlist-arrange-toolbar")).not.toBeNull();
    // Giữ nguyên selection khi vào arrange mode.
    expect(screen.getByRole("checkbox", { name: "Track 1" })).toBeChecked();
  });

  it("kéo group rời rạc (T2,T4) xuống cuối: giữ thứ tự nội bộ, persist đúng 1 lần/drop, không play (Case 3/4/15)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    const onPlay = vi.fn();
    render(<PlaylistView playlistId="pl-1" onPlay={onPlay} />);
    await enterArrange("Track 2", "Track 4");

    dragRow("Track 2", 300);

    await waitFor(() => {
      expect(mocks.updatePlaylist).toHaveBeenCalledTimes(1);
    });
    expect(mocks.updatePlaylist).toHaveBeenCalledWith("pl-1", {
      tracks: [TRACK, TRACK_3, TRACK_5, TRACK_2, TRACK_4],
    });
    await waitFor(() => {
      expect(renderedTitles()).toEqual([
        "Track 1",
        "Track 3",
        "Track 5",
        "Track 2",
        "Track 4",
      ]);
    });
    // Vẫn ở arrange mode, indicator đã sạch, playback không bị đụng.
    expect(screen.getByText("Reorder items")).not.toBeNull();
    expect(screen.queryByTestId("playlist-drop-indicator")).toBeNull();
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("kéo block liên tiếp (T3,T4) lên đầu (Case 2/5)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 3", "Track 4");

    dragRow("Track 3", 10);

    await waitFor(() => {
      expect(mocks.updatePlaylist).toHaveBeenCalledTimes(1);
    });
    expect(mocks.updatePlaylist).toHaveBeenCalledWith("pl-1", {
      tracks: [TRACK_3, TRACK_4, TRACK, TRACK_2, TRACK_5],
    });
    await waitFor(() => {
      expect(renderedTitles()).toEqual([
        "Track 3",
        "Track 4",
        "Track 1",
        "Track 2",
        "Track 5",
      ]);
    });
  });

  it("drop vào chính vùng group: không persist, không đổi order, giữ arrange mode + selection (Case 6/§9.2)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 2", "Track 3");

    // remaining = T1(0) T4(3) T5(4); pointer 100 → insertion 1 → T1 [T2 T3] T4 T5 = order cũ.
    dragRow("Track 2", 100);

    expect(mocks.updatePlaylist).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(renderedTitles()).toEqual([
        "Track 1",
        "Track 2",
        "Track 3",
        "Track 4",
        "Track 5",
      ]);
    });
    expect(screen.getByText("Reorder items")).not.toBeNull();
    expect(screen.getByRole("checkbox", { name: "Track 2" })).toBeChecked();
  });

  it("indicator hiện trong lúc kéo tại đúng vị trí chèn và biến mất sau drop", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 2");

    fireEvent.pointerDown(rowButton("Track 2"), {
      pointerId: 1,
      button: 0,
      clientY: 100,
    });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 300 });

    const indicator = screen.getByTestId("playlist-drop-indicator");
    // remaining T1(0) T3(2) T4(3) T5(4); pointer 300 → chèn cuối → line ở đáy row T5 = 5*60.
    expect(indicator.style.top).toBe("300px");
    expect(indicator.className).toContain("pointer-events-none");

    fireEvent.pointerUp(window, { pointerId: 1, clientY: 300 });

    await waitFor(() => {
      expect(screen.queryByTestId("playlist-drop-indicator")).toBeNull();
    });
  });

  it("select-all: kéo không crash, không persist (không còn gì để chèn quanh) (Case 7)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 1", "Track 2", "Track 3", "Track 4", "Track 5");

    dragRow("Track 3", 300);

    expect(screen.queryByTestId("playlist-drop-indicator")).toBeNull();
    expect(mocks.updatePlaylist).not.toHaveBeenCalled();
    expect(renderedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
  });

  it("playlist 1 item: arrange mode không crash, không persist (Case 9)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await enterArrange("Track 1");

    dragRow("Track 1", 300);

    expect(mocks.updatePlaylist).not.toHaveBeenCalled();
    expect(renderedTitles()).toEqual(["Track 1"]);
    expect(screen.getByText("Reorder items")).not.toBeNull();
  });

  it("kéo từ row không nằm trong group → không có drag, không persist", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 2");

    dragRow("Track 4", 300);

    expect(screen.queryByTestId("playlist-drop-indicator")).toBeNull();
    expect(mocks.updatePlaylist).not.toHaveBeenCalled();
    expect(renderedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
  });

  it("Done: thoát arrange mode, giữ selection, không còn indicator/placeholder (§13)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 2");

    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    expect(screen.queryByText("Reorder items")).toBeNull();
    expect(screen.queryByTestId("playlist-arrange-toolbar")).toBeNull();
    // Về select mode, selection giữ nguyên (convention: user có thể Remove/Arrange tiếp).
    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    expect(screen.getByRole("checkbox", { name: "Track 2" })).toBeChecked();
    expect(screen.queryByTestId("playlist-drop-indicator")).toBeNull();
  });

  it("Cancel: thoát arrange mode VÀ thoát selection mode (bỏ thao tác batch)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 2");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByTestId("playlist-arrange-toolbar")).toBeNull();
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Track 2" })).toBeNull();
    // Normal mode trở lại (nút play-all + Select).
    expect(document.querySelector("button.w-14.h-14")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Select" })).not.toBeNull();
  });

  it("persist fail: rollback về order cũ, không fake success, giữ selection để retry (§11/§22)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    mocks.updatePlaylist.mockResolvedValue(null);
    renderView();
    await enterArrange("Track 2");

    dragRow("Track 2", 300);

    await waitFor(() => {
      expect(mocks.updatePlaylist).toHaveBeenCalledTimes(1);
    });
    expect(renderedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByRole("checkbox", { name: "Track 2" })).toBeChecked();
    expect(screen.getByText("Reorder items")).not.toBeNull();
  });

  it("order mới sống sót qua reload (playlists-updated) (Case 12)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 2");

    dragRow("Track 2", 300);
    await waitFor(() => {
      expect(renderedTitles()).toEqual([
        "Track 1",
        "Track 3",
        "Track 4",
        "Track 5",
        "Track 2",
      ]);
    });

    // Reload như data layer thật: row đã persist order mới.
    mocks.getPlaylistById.mockResolvedValue({
      ...FIVE_TRACK_PLAYLIST,
      tracks: [TRACK, TRACK_3, TRACK_4, TRACK_5, TRACK_2],
    });
    act(() => {
      window.dispatchEvent(new CustomEvent("playlists-updated"));
    });

    await waitFor(() => {
      expect(renderedTitles()).toEqual([
        "Track 1",
        "Track 3",
        "Track 4",
        "Track 5",
        "Track 2",
      ]);
    });
  });

  it("checkboxes vẫn toggle được trong arrange mode (group = selection hiện tại)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await enterArrange("Track 2");

    fireEvent.click(screen.getByRole("checkbox", { name: "Track 4" }));

    expect(screen.getByRole("checkbox", { name: "Track 2" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Track 4" })).toBeChecked();

    // Group mới T2,T4 kéo xuống cuối → cả 2 di chuyển như một block.
    dragRow("Track 4", 300);
    await waitFor(() => {
      expect(mocks.updatePlaylist).toHaveBeenCalledWith("pl-1", {
        tracks: [TRACK, TRACK_3, TRACK_5, TRACK_2, TRACK_4],
      });
    });
  });
});

// MyDrive parity: SongCard lifts on hover (hover:-translate-y-1 +
// hover:shadow-md). The playlist row is BOTH the `group` owner and the card,
// so group-hover:-translate-y-1 would compile to a descendant selector and
// silently do nothing — the lift MUST be a plain hover: utility.
describe("PlaylistView row hover lift (MyDrive parity)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("row carries the hover lift, shadow, transition duration and hover background", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    const row = rowEl("Track 1");
    expect(row.className).toContain("hover:-translate-y-1");
    expect(row.className).toContain("hover:shadow-md");
    expect(row.className).toContain("duration-300");
    expect(row.className).toContain("hover:bg-gray-100");
    expect(row.className).toContain("dark:hover:bg-[#2a2b2f]");
  });

  it("row never uses group-hover:-translate-y-1 (group and card are the same element)", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    expect(rowEl("Track 1").className).not.toContain(
      "group-hover:-translate-y-1",
    );
    // The ancestor `group` utilities on the row itself stay intact.
    expect(rowEl("Track 1").className).toContain("group");
  });

  it("row reserves 12px bottom space so the 4px lift never overlaps the row above", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    // h-10 tile (40px) + pt-2 (8px) + pb-3 (12px) = 60px, which is exactly the
    // virtualizer's estimateSize; the pb-3 half of that pair lives here.
    expect(rowEl("Track 1").className).toContain("pb-3");
  });

  it("virtualizer estimateSize matches the real 60px row height", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    const options = lastEstimateSize();
    expect(options).toBe(60);
    expect(options).toBe(PLAYLIST_ROW_HEIGHT);
  });

  it("keeps arrange-mode cursor/drag-ghost classes untouched", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Track 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrange" }));

    const row = rowEl("Track 1");
    expect(row.className).toContain("cursor-grab");
    expect(row.className).toContain("touch-none");
  });
});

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

// Slice 3 — Ctrl/Cmd+A selects every track of the current playlist
// (idempotently), anchored on the first displayed row, while the PlaylistView
// owns the chord (not text inputs, not the docked queue pane, not overlays).
describe("PlaylistView Ctrl+A select all (Slice 3)", () => {
  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.removeTracksFromPlaylist.mockResolvedValue(true);
  });

  afterEach(() => {
    virtualRenderLimit.count = Number.POSITIVE_INFINITY;
    cleanup();
    vi.clearAllMocks();
  });

  function row(title: string): HTMLElement {
    const el = screen.getByText(title).closest("div[role='button']");
    if (el === null) throw new Error(`expected row button for ${title}`);
    return el as HTMLElement;
  }

  function checkbox(title: string): HTMLInputElement {
    return screen.getByRole<HTMLInputElement>("checkbox", { name: title });
  }

  function checkedTitles(): string[] {
    return ["Track 1", "Track 2", "Track 3", "Track 4", "Track 5"].filter(
      (title) => checkbox(title).checked,
    );
  }

  function focus(el: HTMLElement): void {
    act(() => {
      el.focus();
    });
    expect(document.activeElement).toBe(el);
  }

  function pressCtrlA(target: Element): boolean {
    return fireEvent.keyDown(target, { key: "a", ctrlKey: true });
  }

  async function renderFive(): Promise<{ onPlay: ReturnType<typeof vi.fn> }> {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    const onPlay = vi.fn();
    render(<PlaylistView playlistId="pl-1" onPlay={onPlay} />);
    await screen.findByText("Track 1");
    return { onPlay };
  }

  it("Ctrl+A chọn toàn bộ tracks, vào selection mode (toolbar hiện) và anchor = row đầu", async () => {
    await renderFive();
    const first = row("Track 1");
    focus(first);

    expect(pressCtrlA(first)).toBe(false);

    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Unselect all" })).not.toBeNull();
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    // The header play-all button is replaced by the selection toolbar.
    expect(document.querySelector("button.w-14.h-14")).toBeNull();
  });

  it("list dài virtualized chỉ render một phần vẫn chọn đủ mọi track", async () => {
    const tracks = Array.from({ length: 25 }, (_, index) => ({
      ...TRACK,
      id: `v${String(index)}`,
      title: `Song ${String(index)}`,
    }));
    mocks.getPlaylistById.mockResolvedValue({
      ...FIVE_TRACK_PLAYLIST,
      tracks,
    });
    virtualRenderLimit.count = 3;
    renderView();
    await screen.findByText("Song 0");
    expect(document.querySelectorAll("h4").length).toBeLessThanOrEqual(3);

    const firstRow = row("Song 0");
    focus(firstRow);
    expect(pressCtrlA(firstRow)).toBe(false);

    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Unselect all" })).not.toBeNull();
    for (const box of screen.getAllByRole("checkbox")) {
      expect(box).toBeChecked();
    }

    fireEvent.click(screen.getByTestId("queue-remove-selected"));
    await waitFor(() => {
      expect(mocks.removeTracksFromPlaylist).toHaveBeenCalledTimes(1);
    });
    const [playlistId, ids] = mocks.removeTracksFromPlaylist.mock.calls[0] as [
      string,
      string[],
    ];
    expect(playlistId).toBe("pl-1");
    expect(ids).toHaveLength(25);
    expect(ids).toContain("v0");
    expect(ids).toContain("v24");
  });

  it("Ctrl+A idempotent: lần 2 không clear; bỏ chọn 1 row rồi Ctrl+A chọn lại đủ", async () => {
    await renderFive();
    focus(row("Track 1"));
    expect(pressCtrlA(row("Track 1"))).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);

    // Second Ctrl+A: all stays selected and the toolbar still reads Unselect all.
    const box = checkbox("Track 2");
    focus(box);
    expect(pressCtrlA(box)).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByRole("button", { name: "Unselect all" })).not.toBeNull();

    // Uncheck one row, then Ctrl+A restores every row.
    fireEvent.click(checkbox("Track 3"));
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByRole("button", { name: "Select all" })).not.toBeNull();

    focus(checkbox("Track 2"));
    expect(pressCtrlA(checkbox("Track 2"))).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByRole("button", { name: "Unselect all" })).not.toBeNull();
  });

  it("sau Ctrl+A: Shift+click item k → range [đầu..k]; Ctrl+click toggle + dời anchor", async () => {
    await renderFive();
    focus(row("Track 1"));
    expect(pressCtrlA(row("Track 1"))).toBe(false);

    fireEvent.click(screen.getByText("Track 3"), { shiftKey: true });
    expect(checkedTitles()).toEqual(["Track 1", "Track 2", "Track 3"]);

    // Anchor stayed on Track 1: another Shift recomputes from the first row.
    fireEvent.click(screen.getByText("Track 2"), { shiftKey: true });
    expect(checkedTitles()).toEqual(["Track 1", "Track 2"]);

    // Ctrl+click toggles Track 5 in and moves the anchor to Track 5.
    fireEvent.click(screen.getByText("Track 5"), { ctrlKey: true });
    expect(checkedTitles()).toEqual(["Track 1", "Track 2", "Track 5"]);

    // Shift+click now spans backwards from the moved anchor [4..5].
    fireEvent.click(screen.getByText("Track 4"), { shiftKey: true });
    expect(checkedTitles()).toEqual(["Track 4", "Track 5"]);
  });

  it("focus row (role=button) rồi Ctrl+A vẫn hoạt động", async () => {
    await renderFive();
    const target = row("Track 2");
    focus(target);

    expect(pressCtrlA(target)).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
  });

  it("focus checkbox (non-text input) rồi Ctrl+A vẫn hoạt động", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const box = checkbox("Track 1");
    focus(box);

    expect(pressCtrlA(box)).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
  });

  it("focus text input/textarea/contenteditable: Ctrl+A không preventDefault, selection giữ nguyên", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(checkbox("Track 1"));

    const input = document.createElement("input");
    input.type = "text";
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    editable.tabIndex = 0;
    const targets: HTMLElement[] = [input, textarea, editable];
    for (const el of targets) document.body.appendChild(el);
    try {
      for (const el of targets) {
        focus(el);
        expect(pressCtrlA(el)).toBe(true);
        expect(checkedTitles()).toEqual(["Track 1"]);
        expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
      }
    } finally {
      for (const el of targets) el.remove();
    }
  });

  it("focus trong queue panel: Playlist không xử lý (không preventDefault, selection giữ nguyên)", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(checkbox("Track 1"));

    const queuePanel = document.createElement("div");
    queuePanel.setAttribute("data-testid", "queue-panel");
    const queueItem = document.createElement("button");
    queueItem.type = "button";
    queuePanel.appendChild(queueItem);
    document.body.appendChild(queuePanel);
    try {
      focus(queueItem);
      expect(pressCtrlA(queueItem)).toBe(true);
      expect(checkedTitles()).toEqual(["Track 1"]);
    } finally {
      queuePanel.remove();
    }
  });

  it("role=menu đang mở: Ctrl+A không xử lý", async () => {
    await renderFive();
    fireEvent.contextMenu(screen.getByText("Track 1"), {
      clientX: 5,
      clientY: 6,
    });
    expect(screen.getByRole("menu")).not.toBeNull();

    const target = row("Track 1");
    focus(target);
    expect(pressCtrlA(target)).toBe(true);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("modal role=dialog aria-modal=true đang mở: Ctrl+A không xử lý", async () => {
    await renderFive();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    try {
      const target = row("Track 1");
      focus(target);
      expect(pressCtrlA(target)).toBe(true);
      expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
      expect(screen.queryByRole("checkbox")).toBeNull();
    } finally {
      dialog.remove();
    }
  });

  it("cropper đang mở (isCropperOpen): Ctrl+A không xử lý", async () => {
    await renderFive();
    const fileInput =
      document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput as HTMLInputElement, {
      target: {
        files: [new File(["cover"], "cover.png", { type: "image/png" })],
      },
    });
    await screen.findByTestId("image-cropper-modal");

    const target = row("Track 1");
    focus(target);
    expect(pressCtrlA(target)).toBe(true);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("arrange mode: Ctrl+A vẫn chọn tất cả (nhất quán checkbox) và giữ arrange mode", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(checkbox("Track 1"));
    fireEvent.click(screen.getByRole("button", { name: "Arrange" }));
    expect(screen.getByTestId("playlist-arrange-toolbar")).not.toBeNull();

    const target = row("Track 2");
    focus(target);
    expect(pressCtrlA(target)).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByTestId("playlist-arrange-toolbar")).not.toBeNull();
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
  });

  it("playlist rỗng: Ctrl+A vẫn consume chord nhưng no-op, không vào selection mode", async () => {
    mocks.getPlaylistById.mockResolvedValue({
      ...FIVE_TRACK_PLAYLIST,
      tracks: [],
    });
    renderView();
    await screen.findByText("This playlist is empty");

    expect(pressCtrlA(document.body)).toBe(false);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("This playlist is empty")).not.toBeNull();
  });

  it("unmount gỡ listener: Ctrl+A không còn bị preventDefault", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    const { unmount } = renderView();
    await screen.findByText("Track 1");
    const target = row("Track 1");
    focus(target);
    expect(pressCtrlA(target)).toBe(false);

    unmount();
    expect(pressCtrlA(document.body)).toBe(true);
  });
});

describe("PlaylistView source-aware selection and removal (D6)", () => {
  const RAW_ID = "-1001:7";
  const MIXED_COLLISION_PLAYLIST: Playlist = {
    ...FULL_PLAYLIST,
    tracks: [
      {
        id: RAW_ID,
        title: "Drive Collision",
        artist: "Drive Artist",
        streamUrl: "https://example.com/drive.mp3",
        source: "google",
        parentId: "parent-drive",
        parentName: "Drive Folder",
      },
      {
        id: RAW_ID,
        title: "Telegram Collision",
        artist: "Telegram Artist",
        streamUrl: "",
        source: "telegram",
        parentId: "parent-tg",
        parentName: "Telegram Channel",
      },
    ],
  };

  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.removeTracksFromPlaylist.mockResolvedValue(true);
    mocks.removeTrackFromPlaylist.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("mixed Drive + Telegram rows sharing a raw id toggle selection independently and bulk-remove only the selected row", async () => {
    mocks.getPlaylistById.mockResolvedValue(MIXED_COLLISION_PLAYLIST);
    renderView();
    await screen.findByText("Telegram Collision");

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const driveCheckbox = screen.getByRole("checkbox", {
      name: "Drive Collision",
    });
    const telegramCheckbox = screen.getByRole("checkbox", {
      name: "Telegram Collision",
    });

    fireEvent.click(telegramCheckbox);
    expect(telegramCheckbox).toBeChecked();
    expect(driveCheckbox).not.toBeChecked();

    fireEvent.click(driveCheckbox);
    expect(driveCheckbox).toBeChecked();
    expect(telegramCheckbox).toBeChecked();

    fireEvent.click(driveCheckbox);
    expect(driveCheckbox).not.toBeChecked();
    expect(telegramCheckbox).toBeChecked();

    fireEvent.click(screen.getByTestId("queue-remove-selected"));
    await waitFor(() => {
      expect(mocks.removeTracksFromPlaylist).toHaveBeenCalledWith("pl-1", [
        "telegram:-1001:7",
      ]);
    });
  });

  it("row menu Remove on a Telegram row passes its source-aware identity key", async () => {
    mocks.getPlaylistById.mockResolvedValue(MIXED_COLLISION_PLAYLIST);
    renderView();
    await screen.findByText("Telegram Collision");

    fireEvent.contextMenu(screen.getByText("Telegram Collision"), {
      clientX: 12,
      clientY: 34,
    });
    const menu = screen.getByRole("menu");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Remove from playlist" }),
    );

    await waitFor(() => {
      expect(mocks.removeTrackFromPlaylist).toHaveBeenCalledWith(
        "pl-1",
        "telegram:-1001:7",
      );
    });
  });

  it("row menu Select multiple items anchors on the source-aware identity key", async () => {
    mocks.getPlaylistById.mockResolvedValue(MIXED_COLLISION_PLAYLIST);
    renderView();
    await screen.findByText("Telegram Collision");

    fireEvent.contextMenu(screen.getByText("Telegram Collision"), {
      clientX: 12,
      clientY: 34,
    });
    const menu = screen.getByRole("menu");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Select multiple items" }),
    );

    expect(
      screen.getByRole("checkbox", { name: "Telegram Collision" }),
    ).toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: "Drive Collision" }),
    ).not.toBeChecked();
  });
});
