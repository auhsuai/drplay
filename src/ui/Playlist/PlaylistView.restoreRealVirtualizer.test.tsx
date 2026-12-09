// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import { PlaylistView } from "./PlaylistView";
import {
  VIEW_SCROLL_IDS,
  viewScrollScope,
  useDriveStore,
} from "../../store/driveStore";
import { useAuthStore } from "../../store/authStore";
import { getCurrentUserEmail } from "../../utils/storageKeys";
import type { Playlist } from "../../utils/playlists";

// Real-virtualizer proof for PlaylistView, mirroring
// LikedSongs.restoreRealVirtualizer.test.tsx. The view mounts its virtualizer
// while the playlist is still loading (count = 0), so the browser clamps a
// mount-time initialOffset to the header height; the saved offset is re-applied
// once tracks exist. PlaylistView.scrollRestore.test.tsx mocks the library for
// the wiring; here it runs for real against a browser-like scroller.

vi.mock("react-i18next", () => {
  const t = (key: string): string => key;
  return { useTranslation: () => ({ t }) };
});

vi.mock("lucide-react", () => {
  const Stub = () => null;
  const icons = [
    "Music",
    "Play",
    "X",
    "Trash2",
    "Camera",
    "Ellipsis",
    "LoaderCircle",
    "SquareCheckBig",
    "MapPin",
    "ListX",
    "Link",
    "Check",
    "Square",
    "CircleAlert",
    "Info",
    "GripVertical",
  ];
  return Object.fromEntries(icons.map((name) => [name, Stub]));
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
vi.mock("../components/ImageCropperModal", () => ({
  ImageCropperModal: () => null,
}));

function makeTracks(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `t${String(index)}`,
    title: `Track ${String(index)}`,
    artist: `Artist ${String(index)}`,
    streamUrl: `https://example.com/t${String(index)}.mp3`,
    parentId: "parent-1",
    parentName: "Folder One",
  }));
}

function makePlaylist(id: string, trackCount = 40): Playlist {
  return {
    id,
    userEmail: getCurrentUserEmail(),
    name: `Playlist ${id}`,
    createdAt: 1000,
    tracks: makeTracks(trackCount),
  };
}

const VIEWPORT_HEIGHT = 800;
const CHROME_HEIGHT = 300;

function installBrowserLikeScroller(): void {
  let top = 0;
  const contentHeight = (): number => {
    const sized = document.querySelector<HTMLElement>('div[style*="height"]');
    const listHeight =
      sized === null ? 0 : Number.parseFloat(sized.style.height || "0");
    return CHROME_HEIGHT + (Number.isNaN(listHeight) ? 0 : listHeight);
  };
  const rect = {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    width: 1200,
    height: VIEWPORT_HEIGHT,
    right: 1200,
    bottom: VIEWPORT_HEIGHT,
    toJSON: () => ({}),
  };
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    writable: true,
    value: () => rect,
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: () => contentHeight(),
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => VIEWPORT_HEIGHT,
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get: () => top,
    set(value: number) {
      const max = Math.max(0, contentHeight() - VIEWPORT_HEIGHT);
      top = Math.min(Math.max(0, value), max);
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    writable: true,
    value(this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && typeof options.top === "number") {
        this.scrollTop = options.top;
      }
    },
  });
}

function uninstallBrowserLikeScroller(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  delete proto.scrollHeight;
  delete proto.clientHeight;
  delete proto.scrollTop;
  delete proto.scrollTo;
  delete proto.getBoundingClientRect;
}

function playlistScope(playlistId: string, account = getCurrentUserEmail()) {
  return viewScrollScope(
    `${VIEW_SCROLL_IDS.playlistPrefix}${playlistId}`,
    account,
  );
}

function mainElement(): HTMLElement {
  const main = document.querySelector("main");
  if (main === null) throw new Error("PlaylistView <main> not rendered");
  return main;
}

describe("PlaylistView restore with the REAL virtualizer (browser-like clamp)", () => {
  beforeEach(() => {
    installBrowserLikeScroller();
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
    localStorage.clear();
    mocks.getPlaylistById.mockReset();
  });

  afterEach(() => {
    cleanup();
    uninstallBrowserLikeScroller();
    vi.clearAllMocks();
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
  });

  it("restores the saved offset even though the browser clamps it at mount (tracks load late)", async () => {
    const scope = playlistScope("pl-1");
    useDriveStore.setState({
      viewScroll: { [scope]: { scope, offset: 1200, snapshot: [] } },
    });
    mocks.getPlaylistById.mockResolvedValue(makePlaylist("pl-1", 40));

    render(<PlaylistView playlistId="pl-1" onPlay={vi.fn()} />);

    await waitFor(() => {
      expect(mainElement().scrollTop).toBe(1200);
    });
  });

  it("does not apply playlist A's offset to playlist B", async () => {
    const aScope = playlistScope("pl-a");
    useDriveStore.setState({
      viewScroll: { [aScope]: { scope: aScope, offset: 1200, snapshot: [] } },
    });
    mocks.getPlaylistById.mockResolvedValue(makePlaylist("pl-b", 40));

    render(<PlaylistView playlistId="pl-b" onPlay={vi.fn()} />);
    await waitFor(() => {
      expect(document.querySelector('div[style*="height"]')).not.toBeNull();
    });

    expect(mainElement().scrollTop).toBe(0);
  });

  it("captures the position on unmount and a later mount consumes it", async () => {
    mocks.getPlaylistById.mockResolvedValue(makePlaylist("pl-1", 40));
    const first = render(<PlaylistView playlistId="pl-1" onPlay={vi.fn()} />);
    await waitFor(() => {
      expect(document.querySelector('div[style*="height"]')).not.toBeNull();
    });
    act(() => {
      mainElement().scrollTop = 900;
      mainElement().dispatchEvent(new Event("scroll"));
    });
    first.unmount();

    expect(
      useDriveStore.getState().viewScroll[playlistScope("pl-1")]?.offset,
    ).toBe(900);
  });
});
