// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLAYLIST_ROW_HEIGHT } from "./arrangeReorder";
import en from "../../locales/en/translation.json";
import {
  FULL_PLAYLIST,
  FIVE_TRACK_PLAYLIST,
  renderView,
  rowEl,
  lastEstimateSize,
} from "./testUtils";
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
describe("PlaylistView keyboard card navigation setting", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("ON: row is tabbable and Enter plays", async () => {
    const onPlay = vi.fn();
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView("pl-1", onPlay);
    await screen.findByText("Track 1");
    const row = rowEl("Track 1");
    expect(row.getAttribute("tabindex")).toBe("0");
    expect(row.getAttribute("data-keyboard-card-nav")).toBeNull();
    fireEvent.keyDown(row, { key: "Enter" });
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("OFF: row leaves the tab order, ignores Enter/Space, still plays on click", async () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "false");
    const onPlay = vi.fn();
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView("pl-1", onPlay);
    await screen.findByText("Track 1");
    const row = rowEl("Track 1");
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
describe("PlaylistView row hover lift (MyDrive parity)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const innerEl = (title: string): HTMLElement =>
    rowEl(title).firstElementChild as HTMLElement;

  it("inner card carries the hover lift, shadow, transition duration and hover background; root hitbox stays put", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    const row = rowEl("Track 1");
    const inner = innerEl("Track 1");
    expect(row.className).toContain("group");
    expect(row.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(inner.className).toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).toContain("duration-300");
    expect(inner.className).toContain("hover:bg-gray-100");
    expect(inner.className).toContain("dark:hover:bg-[#2a2b2f]");
    expect(inner.className).toContain("active:scale-[0.99]");
  });

  it("root never translates on hover; only the inner card uses group-hover:-translate-y-1", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    const row = rowEl("Track 1");
    expect(row.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(innerEl("Track 1").className).toContain(
      "group-hover:-translate-y-1",
    );
    // The ancestor `group` utilities on the row itself stay intact.
    expect(row.className).toContain("group");
  });

  it("inner card reserves 12px bottom space so the 4px lift never overlaps the row above", async () => {
    mocks.getPlaylistById.mockResolvedValue(FULL_PLAYLIST);
    renderView();
    await screen.findByText("Track 1");

    // h-10 tile (40px) + pt-2 (8px) + pb-3 (12px) = 60px, which is exactly the
    // virtualizer's estimateSize; the pb-3 half of that pair lives here.
    expect(innerEl("Track 1").className).toContain("pb-3");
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
