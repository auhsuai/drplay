// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { HomeTab } from "./HomeTab";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("lucide-react", () => {
  const Stub = () => null;
  return {
    Clock: Stub,
    Sparkles: Stub,
    Folder: Stub,
    Repeat: Stub,
    PlusCircle: Stub,
  };
});

vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));

const mocks = vi.hoisted(() => ({
  useHomeData: vi.fn(),
  FullRecentViewSpy: vi.fn(
    (props: { recent: Track[]; onBack: () => void; title?: string }) => {
      void props;
      return null;
    },
  ),
}));

vi.mock("./useHomeData", () => ({
  useHomeData: mocks.useHomeData,
}));

vi.mock("../../hooks/useResponsiveItems", () => ({
  useResponsiveItems: () => 5,
}));

type PremiumGridMockProps = {
  items: Track[];
  onPlay?: (track: Track, contextQueue?: Track[]) => void;
  isOverlay?: (track: Track, index: number) => boolean;
  onOverlayClick?: () => void;
};

vi.mock("./components/PremiumGrid", () => ({
  PremiumGrid: ({
    items,
    onPlay,
    isOverlay,
    onOverlayClick,
  }: PremiumGridMockProps) => (
    <div>
      {items.map((track, index) =>
        isOverlay?.(track, index) === true ? (
          <button
            key={track.id}
            type="button"
            data-testid={`premium-overlay-${track.id}`}
            onClick={onOverlayClick}
          >
            {track.title}
          </button>
        ) : (
          <button
            key={track.id}
            type="button"
            data-testid={`premium-card-${track.id}`}
            onClick={() => {
              onPlay?.(track);
            }}
          >
            {track.title}
          </button>
        ),
      )}
    </div>
  ),
}));

vi.mock("./components/FullRecentView", () => ({
  FullRecentView: (props: {
    recent: Track[];
    onBack: () => void;
    title?: string;
  }) => {
    mocks.FullRecentViewSpy(props);
    return (
      <div data-testid="full-recent-view">
        <button
          type="button"
          data-testid="full-recent-back"
          onClick={props.onBack}
        >
          back
        </button>
      </div>
    );
  },
}));

function makeTracks(n: number, prefix: string): Track[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${String(i)}`,
    title: `${prefix} Track ${String(i)}`,
    artist: "Artist",
    streamUrl: "https://example.invalid/stream",
  }));
}

function setHomeData(over: Record<string, unknown> = {}) {
  mocks.useHomeData.mockReturnValue({
    recent: [],
    heavy: [],
    discover: [],
    mostVisitedFolders: [],
    recentlyAdded: [],
    greeting: "Hello",
    subtitle: "Subtitle",
    ...over,
  });
}

function installMotion(reduced: boolean) {
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const raf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  vi.stubGlobal("requestAnimationFrame", raf);
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => {
      queue.delete(id);
    }),
  );
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  return {
    raf,
    pending: () => queue.size,
    step(timestamp: number) {
      const batch = [...queue.entries()];
      queue.clear();
      for (const [, cb] of batch) cb(timestamp);
    },
  };
}

function baseProps() {
  return {
    onPlay: vi.fn(),
    onOpenFolder: vi.fn(),
    token: "tok",
    userProfile: null,
    currentTrack: null,
  };
}

function transitionRoot(): HTMLElement {
  return screen.getByTestId("home-view-transition");
}

function contentLayer(): HTMLElement {
  return transitionRoot().querySelector(
    '[data-transition-content="true"]',
  ) as HTMLElement;
}

describe("HomeTab View All / back shared transition", () => {
  beforeEach(() => {
    mocks.useHomeData.mockReset();
    mocks.FullRecentViewSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("entering View All from Recent Files replays the shared fade/slide without blanking or remounting the transition wrapper", () => {
    const raf = installMotion(false);
    setHomeData({
      recent: makeTracks(6, "r"),
      recentlyAdded: makeTracks(2, "n"),
    });
    render(<HomeTab {...baseProps()} />);

    const root = transitionRoot();
    const content = contentLayer();
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(content.style.opacity).toBe("");

    fireEvent.click(screen.getByTestId("premium-overlay-r-4"));

    expect(root.dataset.transitionPhase).toBe("entering");
    expect(screen.getByTestId("full-recent-view")).toBeTruthy();
    expect(screen.queryByTestId("skeleton-row")).toBeNull();
    expect(screen.queryByTestId("skeleton-card")).toBeNull();
    expect(contentLayer()).toBe(content);
    expect(content.style.opacity).toBe("0");
    expect(content.style.transform).toBe("translate3d(0, -12px, 0)");
    expect(raf.pending()).toBe(1);

    act(() => {
      raf.step(0);
      raf.step(150);
    });
    expect(Number(content.style.opacity)).toBeCloseTo(0.5, 2);
    expect(parseFloat(content.style.transform.split(",")[1] ?? "")).toBeCloseTo(
      -6,
      1,
    );

    act(() => {
      raf.step(300);
    });
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
    expect(screen.getByTestId("full-recent-view")).toBeTruthy();

    // Back from the full view replays the same transition into the Home grid.
    fireEvent.click(screen.getByTestId("full-recent-back"));
    expect(root.dataset.transitionPhase).toBe("entering");
    expect(screen.queryByTestId("full-recent-view")).toBeNull();
    expect(screen.getByTestId("premium-overlay-r-4")).toBeTruthy();
    expect(contentLayer()).toBe(content);
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
  });

  it("entering View All from Recently Added and back both replay the shared fade/slide", () => {
    const raf = installMotion(false);
    setHomeData({
      recent: makeTracks(2, "r"),
      recentlyAdded: makeTracks(6, "n"),
    });
    render(<HomeTab {...baseProps()} />);

    fireEvent.click(screen.getByTestId("premium-overlay-n-4"));

    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(screen.getByTestId("full-recent-view")).toBeTruthy();
    expect(contentLayer().style.opacity).toBe("0");
    const calls = mocks.FullRecentViewSpy.mock.calls;
    const lastCall = calls[calls.length - 1]?.[0];
    expect(lastCall?.title).toBe("home.recently_added");
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    fireEvent.click(screen.getByTestId("full-recent-back"));
    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(screen.getByTestId("premium-overlay-n-4")).toBeTruthy();
    expect(contentLayer().style.opacity).toBe("0");
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(150);
    });
    expect(Number(contentLayer().style.opacity)).toBeCloseTo(0.5, 2);
    act(() => {
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
  });

  it("Backspace back from a full view replays the shared fade/slide into the grid", () => {
    const raf = installMotion(false);
    setHomeData({
      recent: makeTracks(6, "r"),
      recentlyAdded: makeTracks(2, "n"),
    });
    render(<HomeTab {...baseProps()} />);
    fireEvent.click(screen.getByTestId("premium-overlay-r-4"));
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    fireEvent.keyDown(window, { key: "Backspace" });

    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(screen.queryByTestId("full-recent-view")).toBeNull();
    expect(screen.getByTestId("premium-overlay-r-4")).toBeTruthy();
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
  });

  it("keeps the height-chain classes on the transition and content wrappers", () => {
    installMotion(true);
    setHomeData({
      recent: makeTracks(6, "r"),
      recentlyAdded: makeTracks(2, "n"),
    });
    render(<HomeTab {...baseProps()} />);
    expect(transitionRoot().className).toContain("flex-1");
    expect(transitionRoot().className).toContain("min-h-0");
    expect(transitionRoot().className).toContain("flex-col");
    expect(contentLayer().className).toContain("flex-1");
    expect(contentLayer().className).toContain("min-h-0");
    expect(contentLayer().className).toContain("flex-col");
  });

  it("snaps instantly under prefers-reduced-motion for View All and Back without scheduling rAF", () => {
    const raf = installMotion(true);
    setHomeData({
      recent: makeTracks(6, "r"),
      recentlyAdded: makeTracks(2, "n"),
    });
    render(<HomeTab {...baseProps()} />);

    fireEvent.click(screen.getByTestId("premium-overlay-r-4"));
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(screen.getByTestId("full-recent-view")).toBeTruthy();
    expect(raf.raf).not.toHaveBeenCalled();
    expect(contentLayer().style.opacity).toBe("");

    fireEvent.click(screen.getByTestId("full-recent-back"));
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(screen.getByTestId("premium-overlay-r-4")).toBeTruthy();
    expect(raf.raf).not.toHaveBeenCalled();
    expect(contentLayer().style.opacity).toBe("");
  });
});
