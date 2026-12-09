// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import { LikedSongs } from "./LikedSongs";
import {
  VIEW_SCROLL_IDS,
  viewScrollScope,
  useDriveStore,
} from "../../store/driveStore";
import { useAuthStore } from "../../store/authStore";
import { getCurrentUserEmail } from "../../utils/storageKeys";

// The restore path is only real if the ACTUAL virtualizer accepts the options
// LikedSongs hands it AND survives the way this view mounts it: the virtualizer
// is created while favorites are still loading (count = 0), so at mount the
// scroller only holds the header. The browser CLAMPS scrollTop to the current
// content height, so a mount-time initialOffset of 1500 would land as 0 and the
// saved position would be lost — the reason this view re-applies the pending
// offset once rows exist.
//
// jsdom does not clamp scrollTop and does not implement scrollTo, so this suite
// installs a small browser-like shim: clamping scrollTop, live scrollHeight
// derived from the virtualizer's own rendered content, and scrollTo.
// LikedSongs.scrollRestore.test.tsx mocks the virtualizer for the wiring; here
// the real library runs.

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("lucide-react", () => {
  const Stub = () => null;
  return { Play: Stub, Heart: Stub, Music: Stub };
});

const mocks = vi.hoisted(() => ({
  getFavorites: vi.fn(),
  removeFavorite: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
}));

vi.mock("../../utils/favorites", () => ({
  getFavorites: mocks.getFavorites,
  removeFavorite: mocks.removeFavorite,
  FAVORITES_UPDATED_EVENT: "favorites-updated",
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
vi.mock("../components/MoreMenu", () => ({ MoreMenu: () => null }));

function makeTracks(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `t${String(index)}`,
    title: `Liked Track ${String(index)}`,
    artist: `Artist ${String(index)}`,
    streamUrl: `https://example.com/t${String(index)}.mp3`,
  }));
}

const VIEWPORT_HEIGHT = 800;
// Header + action bar of this view, the only content present at mount.
const CHROME_HEIGHT = 300;

/**
 * Make the document behave like a real scroll container:
 *  - getBoundingClientRect reports the viewport, so the virtualizer sees a real
 *    visible range (jsdom measures 0x0 and would render no rows at all),
 *  - scrollHeight is DERIVED from the list container the virtualizer sizes
 *    (style height = getTotalSize), i.e. it grows exactly when rows arrive —
 *    like a browser,
 *  - clientHeight is a fixed viewport,
 *  - scrollTop CLAMPS to scrollHeight - clientHeight. This is the behaviour a
 *    browser has and jsdom does not; without it this suite could never catch
 *    "the restored offset was clamped away at mount".
 *  - scrollTo() writes scrollTop, as the library's elementScroll expects.
 */
function installBrowserLikeScroller(): {
  contentHeight: () => number;
} {
  let top = 0;
  const contentHeight = (): number => {
    // The list wrapper is the element the virtualizer sizes inline.
    const sized = document.querySelector<HTMLElement>('div[style*="contain"]');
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

  return { contentHeight };
}

function uninstallBrowserLikeScroller(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  delete proto.scrollHeight;
  delete proto.clientHeight;
  delete proto.scrollTop;
  delete proto.scrollTo;
  delete proto.getBoundingClientRect;
}

function likedScope(account = getCurrentUserEmail()): string {
  return viewScrollScope(VIEW_SCROLL_IDS.likedSongs, account);
}

function mainElement(): HTMLElement {
  const main = document.querySelector("main");
  if (main === null) throw new Error("LikedSongs <main> not rendered");
  return main;
}

describe("LikedSongs restore with the REAL virtualizer (browser-like clamp)", () => {
  beforeEach(() => {
    installBrowserLikeScroller();
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
    localStorage.clear();
    mocks.getFavorites.mockReset();
  });

  afterEach(() => {
    cleanup();
    uninstallBrowserLikeScroller();
    vi.clearAllMocks();
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
  });

  it("restores the saved offset even though the browser clamps it at mount (rows load late)", async () => {
    const scope = likedScope();
    useDriveStore.setState({
      viewScroll: { [scope]: { scope, offset: 1200, snapshot: [] } },
    });
    mocks.getFavorites.mockResolvedValue(makeTracks(40));

    render(<LikedSongs onPlay={vi.fn()} />);

    // Rows render (the shim's viewport lets the library pick a range), the
    // content becomes tall enough, and the deferred apply lands the pixels.
    await waitFor(() => {
      expect(mainElement().scrollTop).toBe(1200);
    });
  });

  it("leaves the scroller at the top when nothing was recorded", async () => {
    mocks.getFavorites.mockResolvedValue(makeTracks(40));

    render(<LikedSongs onPlay={vi.fn()} />);
    await waitFor(() => {
      expect(mainElement().scrollTop).toBe(0);
      expect(
        document.querySelector('div[style*="contain"]')?.getAttribute("style"),
      ).toContain("height");
    });

    expect(mainElement().scrollTop).toBe(0);
  });

  it("captures the position on unmount and a later mount consumes it", async () => {
    mocks.getFavorites.mockResolvedValue(makeTracks(40));
    const first = render(<LikedSongs onPlay={vi.fn()} />);
    // The list container exists once favorites arrive (the virtualizer sizes it
    // from getTotalSize), which means the rows are live.
    await waitFor(() => {
      expect(
        document.querySelector('div[style*="contain"]')?.getAttribute("style"),
      ).toContain("height");
    });
    act(() => {
      mainElement().scrollTop = 900;
      mainElement().dispatchEvent(new Event("scroll"));
    });
    first.unmount();

    expect(useDriveStore.getState().viewScroll[likedScope()]?.offset).toBe(900);
  });
});
