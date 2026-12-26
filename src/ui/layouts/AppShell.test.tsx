// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TabKey, Track } from "../../types";
import { TABS } from "../../utils/driveConstants";
import { AppShell } from "./AppShell";

// The shell test only owns the drawer POSITION and the prop wiring down to
// PlayerBar/QueuePanel. The real PlayerBar drags AudioController, and the real
// QueuePanel drags the virtualizer/MoreMenu/store — both out of scope here.
const mocks = vi.hoisted(() => ({
  playerProps: { value: null as Record<string, unknown> | null },
  queueProps: { value: null as Record<string, unknown> | null },
  playerMounts: { value: 0 },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("../Sidebar/Sidebar", () => ({
  Sidebar: () => <div data-testid="sidebar-stub" />,
}));

vi.mock("../PlayerBar/PlayerBar", async () => {
  const { useContext, useEffect } = await import("react");
  const { SeekLabelHostContext } =
    await import("../components/seekLabelPlacement");
  return {
    PlayerBar: (props: Record<string, unknown>) => {
      mocks.playerProps.value = props;
      useEffect(() => {
        mocks.playerMounts.value += 1;
      }, []);
      const seekHost = useContext(SeekLabelHostContext);
      return (
        <div
          data-testid="player-bar-stub"
          data-seek-labels-enabled={String(seekHost?.enabled)}
        />
      );
    },
  };
});

vi.mock("../PlayerBar/QueuePanel", () => ({
  QueuePanel: (props: Record<string, unknown>) => {
    mocks.queueProps.value = props;
    return <div data-testid="queue-panel-stub" />;
  },
}));

function baseProps() {
  return {
    isLoggedIn: true,
    appRootFolder: "root",
    showFolderSelection: false,
    activeTab: TABS.home as TabKey,
    onTabChange: vi.fn(),
    userProfile: null,
    onLogout: vi.fn(),
    isSidebarOpen: true,
    onToggleSidebar: vi.fn(),
    token: "tok",
    isNowPlayingOpen: false,
    currentTrack: null as Track | null,
    loadNonce: 0,
    isPlaying: false,
    onTogglePlay: vi.fn(),
    onNextTrack: vi.fn(),
    onPrevTrack: vi.fn(),
    isDownloading: false,
    playMode: "normal" as const,
    onTogglePlayMode: vi.fn(),
    onSelectTrack: vi.fn(),
    onExpandNowPlaying: vi.fn(),
    isQueueOpen: true,
    onToggleQueue: vi.fn(),
    onCloseQueue: vi.fn(),
    tabContent: <div data-testid="tab-content-probe" />,
  };
}

function createFakeRaf() {
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();
  const raf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  const caf = vi.fn((id: number) => {
    queue.delete(id);
  });
  vi.stubGlobal("requestAnimationFrame", raf);
  vi.stubGlobal("cancelAnimationFrame", caf);
  return {
    pending: () => queue.size,
    step(timestamp: number) {
      const batch = [...queue.entries()];
      queue.clear();
      for (const [, cb] of batch) cb(timestamp);
    },
  };
}

function stubMatchMedia(reduced: boolean) {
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
}

let raf: ReturnType<typeof createFakeRaf>;

beforeEach(() => {
  mocks.playerProps.value = null;
  mocks.queueProps.value = null;
  mocks.playerMounts.value = 0;
  raf = createFakeRaf();
  stubMatchMedia(false);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AppShell queue drawer", () => {
  it("QueuePanel là anh em cùng cấp của tab content trong row (không nằm trong PlayerBar; list co lại nhường chỗ)", () => {
    render(<AppShell {...baseProps()} />);

    const pane = screen.getByTestId("queue-panel-stub");
    const row = pane.parentElement;
    expect(row).not.toBeNull();
    const rowEl = row as HTMLElement;

    expect(rowEl.className).toContain("relative");
    expect(rowEl.className).toContain("overflow-hidden");
    expect(rowEl.contains(screen.getByTestId("tab-content-probe"))).toBe(true);
    expect(rowEl.contains(screen.getByTestId("player-bar-stub"))).toBe(false);

    // The list column is the one that gives up width: flex-1 + min-w-0, so a
    // docked pane (shrink-0 + width transition) narrows it in flow.
    const column = pane.previousElementSibling as HTMLElement;
    expect(column.className).toContain("flex-1");
    expect(column.className).toContain("min-w-0");
    expect(column.contains(screen.getByTestId("tab-content-probe"))).toBe(true);

    const playerWrapper = screen.getByTestId("playerbar-slot");
    expect(playerWrapper.contains(pane)).toBe(false);
  });

  it("truyền đúng props xuống QueuePanel và PlayerBar", () => {
    const props = baseProps();
    render(<AppShell {...props} />);

    expect(mocks.queueProps.value).toMatchObject({
      open: true,
      activeTab: TABS.home,
    });
    expect(mocks.queueProps.value?.onClose).toBe(props.onCloseQueue);
    expect(mocks.queueProps.value?.onSelectTrack).toBe(props.onSelectTrack);
    expect(mocks.playerProps.value?.isQueueOpen).toBe(true);
    expect(mocks.playerProps.value?.onToggleQueue).toBe(props.onToggleQueue);
  });

  it("isQueueOpen=false vẫn mount pane (giữ chỗ cho exit animation) và cập nhật props", () => {
    const props = baseProps();
    const { rerender } = render(<AppShell {...props} />);
    rerender(<AppShell {...props} isQueueOpen={false} />);

    expect(screen.getByTestId("queue-panel-stub")).toBeTruthy();
    expect(mocks.queueProps.value?.open).toBe(false);
    expect(mocks.playerProps.value?.isQueueOpen).toBe(false);
  });
});

describe("AppShell PlayerBar a11y khi NowPlaying mở (P2-13a-1)", () => {
  function playerWrapper(): HTMLElement {
    return screen.getByTestId("playerbar-slot");
  }

  it("isNowPlayingOpen=true → wrapper aria-hidden + inert (vẫn mount cho curtain)", () => {
    render(<AppShell {...baseProps()} isNowPlayingOpen />);

    const wrapper = playerWrapper();
    expect(wrapper.getAttribute("aria-hidden")).toBe("true");
    expect(wrapper.hasAttribute("inert")).toBe(true);
    // Still mounted: the 700ms collapse animation needs the node present.
    expect(screen.getByTestId("player-bar-stub")).toBeTruthy();
  });

  it("isNowPlayingOpen=false → wrapper tương tác bình thường, không inert", () => {
    render(<AppShell {...baseProps()} />);

    const wrapper = playerWrapper();
    expect(wrapper.getAttribute("aria-hidden")).toBe("false");
    expect(wrapper.hasAttribute("inert")).toBe(false);
  });
});

describe("AppShell shell inert khi modal phủ (P2-13a-2)", () => {
  function shellRoot(): HTMLElement {
    return screen.getByTestId("sidebar-stub").parentElement as HTMLElement;
  }

  it("chưa login (LoginScreen phủ toàn màn hình) → shell aria-hidden + inert", () => {
    render(<AppShell {...baseProps()} isLoggedIn={false} />);

    const shell = shellRoot();
    expect(shell.getAttribute("aria-hidden")).toBe("true");
    expect(shell.hasAttribute("inert")).toBe(true);
  });

  it("chưa có appRootFolder (FolderSelectionGate phủ) → shell aria-hidden + inert", () => {
    render(<AppShell {...baseProps()} appRootFolder={null} />);

    const shell = shellRoot();
    expect(shell.getAttribute("aria-hidden")).toBe("true");
    expect(shell.hasAttribute("inert")).toBe(true);
  });

  it("đang mở folder picker (showFolderSelection=true, đã có root folder) → shell aria-hidden + inert", () => {
    render(<AppShell {...baseProps()} showFolderSelection />);

    const shell = shellRoot();
    expect(shell.getAttribute("aria-hidden")).toBe("true");
    expect(shell.hasAttribute("inert")).toBe(true);
  });

  it("logged-in + có root folder + không mở picker → shell tương tác bình thường", () => {
    render(<AppShell {...baseProps()} />);

    const shell = shellRoot();
    expect(shell.getAttribute("aria-hidden")).toBe("false");
    expect(shell.hasAttribute("inert")).toBe(false);
  });

  it("shell root dùng transition-all duration-700 ease-in-out cho lock/unlock", () => {
    const { rerender } = render(
      <AppShell {...baseProps()} appRootFolder={null} />,
    );
    const shell = shellRoot();
    expect(shell.className).toContain("transition-all");
    expect(shell.className).toContain("duration-700");
    expect(shell.className).toContain("ease-in-out");
    expect(shell.className).toContain("blur-xl");
    expect(shell.className).toContain("scale-[0.97]");
    expect(shell.className).toContain("opacity-40");

    rerender(<AppShell {...baseProps()} />);
    expect(shell.className).toContain("blur-0");
    expect(shell.className).toContain("scale-100");
    expect(shell.className).toContain("opacity-100");
  });
});

describe("AppShell PlayerBar full-width layout", () => {
  // The PlayerBar slot (data-testid=playerbar-slot) is the grid item directly
  // under the shell root and wraps the editor slide/collapse layers. It sits
  // beside Sidebar in the grid, not inside #content-area.
  it("wrapper PlayerBar là con của shell root (cùng cấp Sidebar) và root dùng grid", () => {
    render(<AppShell {...baseProps()} />);

    const shellRoot = screen.getByTestId("sidebar-stub")
      .parentElement as HTMLElement;
    const wrapper = screen.getByTestId("playerbar-slot");

    expect(shellRoot.className).toContain("grid");
    expect(wrapper.parentElement).toBe(shellRoot);
    expect(wrapper).toBe(shellRoot.lastElementChild);
  });

  it("wrapper PlayerBar span cả 2 cột (col-span-2) để kéo full chiều ngang", () => {
    render(<AppShell {...baseProps()} />);

    const wrapper = screen.getByTestId("playerbar-slot");

    expect(wrapper.className).toContain("col-span-2");
  });

  it("wrapper PlayerBar không còn nằm trong #content-area", () => {
    render(<AppShell {...baseProps()} />);

    const contentArea = document.getElementById("content-area") as HTMLElement;
    const wrapper = screen.getByTestId("playerbar-slot");

    expect(contentArea).not.toBeNull();
    expect(contentArea.contains(wrapper)).toBe(false);
  });
});

describe("AppShell ẩn PlayerBar ở Audio Editor + animation đồng bộ rAF", () => {
  function editorSlot(): HTMLElement {
    return screen.getByTestId("playerbar-editor-slot");
  }
  function editorSlide(): HTMLElement {
    return screen.getByTestId("playerbar-editor-slide");
  }

  it("ẩn PlayerBar khi activeTab là Audio Editor nhưng vẫn mounted, state/position giữ nguyên khi quay lại", () => {
    const track = { id: "track-1", title: "Track 1" } as Track;
    const props = {
      ...baseProps(),
      currentTrack: track,
      isPlaying: true,
    };
    const { rerender } = render(
      <AppShell {...props} activeTab={TABS.audioEditor} />,
    );

    const slot = screen.getByTestId("playerbar-slot");
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(slot.hasAttribute("inert")).toBe(true);
    expect(screen.getByTestId("player-bar-stub")).toBeTruthy();
    expect(mocks.playerMounts.value).toBe(1);
    expect(editorSlot()).toHaveAttribute("data-hidden", "true");
    expect(editorSlot().style.height).toBe("0px");
    expect(editorSlide()).toHaveAttribute("data-hidden", "true");
    expect(editorSlide().style.transform).toBe("translateY(100%)");
    expect(screen.getByTestId("player-bar-stub")).toHaveAttribute(
      "data-seek-labels-enabled",
      "false",
    );

    rerender(<AppShell {...props} activeTab={TABS.home} />);
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(150);
    });
    const midHeight = parseFloat(editorSlot().style.height);
    expect(midHeight).toBeGreaterThan(0);
    expect(midHeight).toBeLessThan(98);
    expect(editorSlide().style.transform).not.toBe("translateY(0%)");
    act(() => {
      raf.step(300);
    });
    expect(raf.pending()).toBe(0);
    const stub = screen.getByTestId("player-bar-stub");
    expect(mocks.playerMounts.value).toBe(1);
    expect(stub).toHaveAttribute("data-seek-labels-enabled", "true");
    expect(mocks.playerProps.value?.isPlaying).toBe(true);
    expect(mocks.playerProps.value?.currentTrack).toBe(track);
    expect(slot.getAttribute("aria-hidden")).toBe("false");
    expect(slot.hasAttribute("inert")).toBe(false);
    expect(editorSlot()).toHaveAttribute("data-hidden", "false");
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide()).toHaveAttribute("data-hidden", "false");
    expect(editorSlide().style.transform).toBe("translateY(0%)");
  });

  it("dùng chung một tiến độ p cho height và transform bằng inline style, bỏ transition CSS", () => {
    const props = baseProps();
    const { rerender } = render(<AppShell {...props} />);
    expect(editorSlot().className).not.toContain("transition-[height]");
    expect(editorSlide().className).not.toContain("transition-transform");
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide().style.transform).toBe("translateY(0%)");

    rerender(<AppShell {...props} activeTab={TABS.audioEditor} />);
    act(() => {
      raf.step(0);
      raf.step(150);
    });
    const height = parseFloat(editorSlot().style.height);
    const slideMatch = /translateY\((.+)%\)/.exec(
      editorSlide().style.transform,
    );
    const slideY = Number(slideMatch?.[1]);
    const progress = 1 - height / 98;
    expect(progress).toBeGreaterThan(0);
    expect(progress).toBeLessThan(1);
    expect(slideY).toBeCloseTo(100 * progress, 1);
    expect(editorSlot().className).not.toContain("transition-[height]");
    expect(editorSlide().className).not.toContain("transition-transform");

    act(() => {
      raf.step(300);
    });
    expect(raf.pending()).toBe(0);
    expect(editorSlot().style.height).toBe("0px");
    expect(editorSlide().style.transform).toBe("translateY(100%)");
  });

  it("rapid toggle editor/home nhiều lần không kẹt state và không remount PlayerBar", () => {
    const props = baseProps();
    const { rerender } = render(<AppShell {...props} />);

    for (let i = 0; i < 8; i++) {
      const hidden = i % 2 === 0;
      rerender(
        <AppShell
          {...props}
          activeTab={hidden ? TABS.audioEditor : TABS.home}
        />,
      );
      expect(
        screen.getByTestId("playerbar-slot").getAttribute("aria-hidden"),
      ).toBe(String(hidden));
      expect(editorSlot()).toHaveAttribute("data-hidden", String(hidden));
    }

    rerender(<AppShell {...props} activeTab={TABS.home} />);
    act(() => {
      for (let i = 1; i <= 10; i++) {
        if (raf.pending() > 0) raf.step(i * 50);
      }
    });
    expect(raf.pending()).toBe(0);
    expect(
      screen.getByTestId("playerbar-slot").getAttribute("aria-hidden"),
    ).toBe("false");
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide().style.transform).toBe("translateY(0%)");
    expect(mocks.playerMounts.value).toBe(1);
  });

  it("clips the editor slot only while PlayerBar is hidden/sliding — never while visible (top-edge seek thumb/rail)", () => {
    const props = baseProps();
    const { rerender } = render(<AppShell {...props} />);
    // Visible: the rail is flush with the bar's top edge, so the 12px thumb
    // (and the rail's symmetric hover growth) paints above that edge. An
    // overflow-hidden wrapper here would cut it (A1 root cause).
    expect(editorSlot().className.split(" ")).not.toContain("overflow-hidden");

    rerender(<AppShell {...props} activeTab={TABS.audioEditor} />);
    // Hidden in the editor tab: clip the sliding PlayerBar so its content
    // (including anything protruding above its top edge) never leaks out.
    expect(editorSlot().className.split(" ")).toContain("overflow-hidden");
  });

  it("NowPlaying keeps PlayerBar visible/static: no h-0 collapse, no opacity/transition hide", () => {
    render(<AppShell {...baseProps()} isNowPlayingOpen />);
    const slot = screen.getByTestId("playerbar-slot");
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(slot.hasAttribute("inert")).toBe(true);
    expect(slot.className).not.toContain("h-0");
    expect(slot.className).not.toContain("overflow-hidden");
    expect(slot.className).not.toContain("opacity-0");
    expect(slot.className).not.toContain("transition-all");
    expect(slot.className).not.toContain("drplay-home");
    expect(slot.className).toContain("pointer-events-none");
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide().style.transform).toBe("translateY(0%)");
  });

  it("NowPlaying toggle không chạy rAF editor, slot vẫn 98px, đóng trả lại pointer-events", () => {
    const props = baseProps();
    const { rerender } = render(<AppShell {...props} />);
    expect(editorSlot().style.height).toBe("98px");

    rerender(<AppShell {...props} isNowPlayingOpen />);
    expect(raf.pending()).toBe(0);
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide().style.transform).toBe("translateY(0%)");
    expect(screen.getByTestId("playerbar-slot").className).not.toContain(
      "opacity-0",
    );

    rerender(<AppShell {...props} />);
    expect(raf.pending()).toBe(0);
    expect(editorSlot().style.height).toBe("98px");
    expect(screen.getByTestId("playerbar-slot").className).not.toContain(
      "pointer-events-none",
    );
  });
});
