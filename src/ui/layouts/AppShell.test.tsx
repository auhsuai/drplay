// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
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

beforeEach(() => {
  mocks.playerProps.value = null;
  mocks.queueProps.value = null;
  mocks.playerMounts.value = 0;
});

afterEach(() => {
  cleanup();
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

  it("isNowPlayingOpen=true → wrapper aria-hidden + inert (vẫn mount cho transition)", () => {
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

describe("AppShell ẩn PlayerBar ở Audio Editor + animation trượt", () => {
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
    // Editor-hidden state: height collapses and bar slides down via CSS classes.
    expect(editorSlot()).toHaveAttribute("data-hidden", "true");
    expect(editorSlot().className).toContain("h-0");
    expect(editorSlot().className).not.toContain("h-[98px]");
    expect(editorSlide()).toHaveAttribute("data-hidden", "true");
    expect(editorSlide().className).toContain("translate-y-full");
    expect(editorSlide().className).not.toContain("translate-y-0");
    // Seek tooltip/label portal is disabled while the bar is hidden.
    expect(screen.getByTestId("player-bar-stub")).toHaveAttribute(
      "data-seek-labels-enabled",
      "false",
    );

    rerender(<AppShell {...props} activeTab={TABS.home} />);

    // Same mounted node and props: no remount, no pause/stop/reset.
    const stub = screen.getByTestId("player-bar-stub");
    expect(mocks.playerMounts.value).toBe(1);
    expect(stub).toHaveAttribute("data-seek-labels-enabled", "true");
    expect(mocks.playerProps.value?.isPlaying).toBe(true);
    expect(mocks.playerProps.value?.currentTrack).toBe(track);
    expect(slot.getAttribute("aria-hidden")).toBe("false");
    expect(slot.hasAttribute("inert")).toBe(false);
    expect(editorSlot()).toHaveAttribute("data-hidden", "false");
    expect(editorSlot().className).toContain("h-[98px]");
    expect(editorSlide()).toHaveAttribute("data-hidden", "false");
    expect(editorSlide().className).toContain("translate-y-0");
  });

  it("dùng transition CSS reversible (height + transform) ở cả hai trạng thái, không inline style lock", () => {
    const props = baseProps();
    const { rerender } = render(<AppShell {...props} />);
    const visibleSlotClass = editorSlot().className;
    const visibleSlideClass = editorSlide().className;

    for (const cls of [
      "transition-[height]",
      "duration-300",
      "ease-in-out",
      "motion-reduce:transition-none",
    ]) {
      expect(visibleSlotClass).toContain(cls);
    }
    for (const cls of [
      "transition-transform",
      "duration-300",
      "ease-in-out",
      "motion-reduce:transition-none",
    ]) {
      expect(visibleSlideClass).toContain(cls);
    }
    expect(editorSlot().getAttribute("style")).toBeNull();
    expect(editorSlide().getAttribute("style")).toBeNull();

    rerender(<AppShell {...props} activeTab={TABS.audioEditor} />);
    const hiddenSlotClass = editorSlot().className;
    const hiddenSlideClass = editorSlide().className;
    // Transition property is present in BOTH states so toggling reverses
    // smoothly from the current computed position without JS timers.
    for (const cls of [
      "transition-[height]",
      "duration-300",
      "ease-in-out",
      "motion-reduce:transition-none",
    ]) {
      expect(hiddenSlotClass).toContain(cls);
    }
    for (const cls of [
      "transition-transform",
      "duration-300",
      "ease-in-out",
      "motion-reduce:transition-none",
    ]) {
      expect(hiddenSlideClass).toContain(cls);
    }
    expect(editorSlot().getAttribute("style")).toBeNull();
    expect(editorSlide().getAttribute("style")).toBeNull();
  });

  it("rapid toggle editor/home nhiều lần không kẹt class/state và không remount PlayerBar", () => {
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
      expect(editorSliceExpectedHidden(editorSlot().className)).toBe(hidden);
      expect(editorSliceExpectedHidden(editorSlide().className)).toBe(hidden);
    }

    rerender(<AppShell {...props} activeTab={TABS.home} />);
    expect(
      screen.getByTestId("playerbar-slot").getAttribute("aria-hidden"),
    ).toBe("false");
    expect(editorSlot().className).toContain("h-[98px]");
    expect(editorSlide().className).toContain("translate-y-0");
    expect(mocks.playerMounts.value).toBe(1);
  });

  it("NowPlaying vẫn collapse PlayerBar như cũ trên màn hình khác", () => {
    render(<AppShell {...baseProps()} isNowPlayingOpen />);
    const slot = screen.getByTestId("playerbar-slot");
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(slot.hasAttribute("inert")).toBe(true);
    expect(slot.className).toContain("h-0");
    expect(slot.className).toContain("opacity-0");
    expect(slot.className).toContain("pointer-events-none");
    // Editor slide stays in its expanded/visible state; Now Playing owns the
    // collapse, so closing it returns the bar to normal without stale classes.
    expect(editorSlot().className).toContain("h-[98px]");
    expect(editorSlide().className).toContain("translate-y-0");
  });
});

function editorSliceExpectedHidden(className: string): boolean {
  const collapsed = className.includes("h-0");
  const slidDown = className.includes("translate-y-full");
  if (className.includes("transition-[height]"))
    return collapsed && !className.includes("h-[98px]");
  return slidDown && !className.includes("translate-y-0");
}
