// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaylistView } from "./PlaylistView";
import en from "../../locales/en/translation.json";
import { TRACK, FULL_PLAYLIST, renderView } from "./testUtils";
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