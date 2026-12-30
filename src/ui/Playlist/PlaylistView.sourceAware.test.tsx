// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";
import type { Playlist } from "../../utils/playlists";
import { FULL_PLAYLIST, renderView } from "./testUtils";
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