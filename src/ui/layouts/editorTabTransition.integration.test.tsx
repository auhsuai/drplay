// @vitest-environment jsdom
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TabKey } from "../../types";
import { TABS } from "../../utils/driveConstants";
import { AppShell } from "./AppShell";
import { TabContentRouter } from "./TabContentRouter";

const mocks = vi.hoisted(() => ({
  editorMounts: { value: 0 },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("../Sidebar/Sidebar", () => ({
  Sidebar: () => <div data-testid="sidebar-stub" />,
}));

vi.mock("../PlayerBar/PlayerBar", () => ({
  PlayerBar: () => <div data-testid="player-bar-stub" />,
}));

vi.mock("../PlayerBar/QueuePanel", () => ({
  QueuePanel: () => <div data-testid="queue-panel-stub" />,
}));

vi.mock("../HomeTab/HomeTab", async () => {
  const React = await import("react");
  return {
    HomeTab: () =>
      React.createElement("div", { "data-testid": "home-mock" }, "Home"),
  };
});

vi.mock("../MainContent/MainContent", async () => {
  const React = await import("react");
  return {
    MainContent: () =>
      React.createElement("div", { "data-testid": "drive-mock" }, "My Drive"),
  };
});

vi.mock("../LikedSongs/LikedSongs", async () => {
  const React = await import("react");
  return {
    LikedSongs: () =>
      React.createElement("div", { "data-testid": "liked-mock" }, "Liked"),
  };
});

vi.mock("../Settings/SettingsTab", async () => {
  const React = await import("react");
  return {
    SettingsTab: () =>
      React.createElement(
        "div",
        { "data-testid": "settings-mock" },
        "Settings",
      ),
  };
});

vi.mock("../Playlist/PlaylistView", async () => {
  const React = await import("react");
  return {
    PlaylistView: () =>
      React.createElement(
        "div",
        { "data-testid": "playlist-mock" },
        "Playlist",
      ),
  };
});

vi.mock("../AudioEditor/AudioEditorScreen", async () => {
  const React = await import("react");
  return {
    AudioEditorScreen: () => {
      const [count, setCount] = React.useState(0);
      React.useEffect(() => {
        mocks.editorMounts.value += 1;
      }, []);
      return React.createElement(
        "div",
        { "data-testid": "editor-mock" },
        React.createElement(
          "span",
          { "data-testid": "editor-count" },
          String(count),
        ),
        React.createElement(
          "button",
          {
            type: "button",
            onClick: () => {
              setCount((value) => value + 1);
            },
          },
          "Increment editor",
        ),
      );
    },
  };
});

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

function shellProps(activeTab: TabKey, onTabChange: (tab: TabKey) => void) {
  return {
    isLoggedIn: true,
    appRootFolder: "root",
    showFolderSelection: false,
    activeTab,
    onTabChange,
    userProfile: null,
    onLogout: vi.fn(),
    isSidebarOpen: true,
    onToggleSidebar: vi.fn(),
    token: "tok",
    isNowPlayingOpen: false,
    currentTrack: null,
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
    isQueueOpen: false,
    onToggleQueue: vi.fn(),
    onCloseQueue: vi.fn(),
  };
}

function routerProps(activeTab: TabKey, onSwitchTab: (tab: TabKey) => void) {
  return {
    activeTab,
    isLoggedIn: true,
    userProfile: null,
    token: "tok",
    currentTrack: null,
    onPlayTrack: vi.fn(),
    onOpenFolder: vi.fn(),
    onSwitchTab,
    isLoading: false,
    onBack: vi.fn(),
    hasHistory: false,
    folderHistory: [],
    currentFolderName: "",
    currentFolderId: "",
    onBreadcrumbClick: vi.fn(),
    highlightedFileId: null,
    sortOption: "name",
    setSortOption: vi.fn(),
    theme: "dark" as const,
    setTheme: vi.fn(),
    minimizeToTray: true,
    setMinimizeToTray: vi.fn(),
    setShowFolderSelection: vi.fn(),
    setShowTrashScreen: vi.fn(),
    configSync: null,
    onRetryConfigSync: vi.fn<() => Promise<void>>(),
    isNowPlayingOpen: false,
  };
}

function Harness({ initialTab }: { initialTab: TabKey }) {
  const [activeTab, setActiveTab] = React.useState<TabKey>(initialTab);
  return (
    <div>
      <button
        type="button"
        data-testid="go-home"
        onClick={() => {
          setActiveTab(TABS.home);
        }}
      >
        Home
      </button>
      <button
        type="button"
        data-testid="go-editor"
        onClick={() => {
          setActiveTab(TABS.audioEditor);
        }}
      >
        Editor
      </button>
      <button
        type="button"
        data-testid="go-drive"
        onClick={() => {
          setActiveTab(TABS.myDrive);
        }}
      >
        Drive
      </button>
      <AppShell
        {...shellProps(activeTab, setActiveTab)}
        tabContent={
          <TabContentRouter {...routerProps(activeTab, setActiveTab)} />
        }
      />
    </div>
  );
}

function styleNumber(value: string, pattern: RegExp): number {
  const match = pattern.exec(value);
  if (!match) throw new Error(`cannot parse ${String(pattern)} from ${value}`);
  return Number(match[1]);
}

function editorLayer(): HTMLElement {
  return screen.getByTestId("editor-tab-layer");
}

function editorSlot(): HTMLElement {
  return screen.getByTestId("playerbar-editor-slot");
}

function editorSlide(): HTMLElement {
  return screen.getByTestId("playerbar-editor-slide");
}

describe("Audio Editor tab transition (shared rAF progress + keep-alive)", () => {
  let raf: ReturnType<typeof createFakeRaf>;

  beforeEach(() => {
    mocks.editorMounts.value = 0;
    raf = createFakeRaf();
    stubMatchMedia(false);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("animates editor opacity/translate and playerbar slot/slide from one p, keeps editor mounted and preserves state", async () => {
    render(<Harness initialTab={TABS.home} />);
    expect(screen.queryByTestId("editor-tab-layer")).toBeNull();

    fireEvent.click(screen.getByTestId("go-editor"));
    const layer = editorLayer();
    const mock = await screen.findByTestId("editor-mock");
    expect(layer.style.height).toBe("100vh");
    expect(layer.style.opacity).toBe("0");
    expect(layer.style.transform).toBe("translate3d(0, -12px, 0)");
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide().style.transform).toBe("translateY(0%)");
    expect(screen.getByTestId("home-mock").parentElement?.className).toContain(
      "hidden",
    );

    act(() => {
      raf.step(0);
    });
    expect(Number(layer.style.opacity)).toBeCloseTo(0, 5);
    act(() => {
      raf.step(150);
    });
    const mid = Number(layer.style.opacity);
    expect(mid).toBeGreaterThan(0.4);
    expect(mid).toBeLessThan(0.6);
    expect(parseFloat(editorSlot().style.height)).toBeCloseTo(
      98 * (1 - mid),
      1,
    );
    expect(
      styleNumber(editorSlide().style.transform, /translateY\((.+)%\)/),
    ).toBeCloseTo(100 * mid, 1);
    expect(
      styleNumber(layer.style.transform, /translate3d\(0, (.+)px, 0\)/),
    ).toBeCloseTo((mid - 1) * 12, 1);

    act(() => {
      raf.step(300);
    });
    expect(raf.pending()).toBe(0);
    expect(layer.style.opacity).toBe("1");
    expect(layer.style.transform).toBe("translate3d(0, 0px, 0)");
    expect(layer.style.visibility).toBe("visible");
    expect(layer.style.pointerEvents).toBe("auto");
    expect(layer).toHaveAttribute("aria-hidden", "false");
    expect(layer.hasAttribute("inert")).toBe(false);
    expect(editorSlot().style.height).toBe("0px");
    expect(editorSlide().style.transform).toBe("translateY(100%)");

    fireEvent.click(screen.getByRole("button", { name: "Increment editor" }));
    fireEvent.click(screen.getByRole("button", { name: "Increment editor" }));
    expect(screen.getByTestId("editor-count").textContent).toBe("2");
    expect(mocks.editorMounts.value).toBe(1);

    fireEvent.click(screen.getByTestId("go-home"));
    // Still mounted while fading out; hidden from interaction via inert/aria.
    expect(screen.getByTestId("editor-mock")).toBe(mock);
    expect(editorLayer()).toHaveAttribute("aria-hidden", "true");
    expect(editorLayer().hasAttribute("inert")).toBe(true);
    expect(layer.style.opacity).toBe("1");
    act(() => {
      raf.step(300);
    });
    expect(Number(layer.style.opacity)).toBeCloseTo(1, 5);
    act(() => {
      raf.step(450);
    });
    const exitMid = Number(layer.style.opacity);
    expect(exitMid).toBeGreaterThan(0.4);
    expect(exitMid).toBeLessThan(0.6);
    expect(parseFloat(editorSlot().style.height)).toBeCloseTo(
      98 * (1 - exitMid),
      1,
    );
    act(() => {
      raf.step(600);
    });
    expect(raf.pending()).toBe(0);
    expect(layer.style.opacity).toBe("0");
    expect(layer.style.transform).toBe("translate3d(0, -12px, 0)");
    expect(layer.style.visibility).toBe("hidden");
    expect(layer.style.pointerEvents).toBe("none");
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide().style.transform).toBe("translateY(0%)");
    expect(screen.getByTestId("editor-mock")).toBe(mock);
    expect(mocks.editorMounts.value).toBe(1);
    expect(
      screen.getByTestId("home-mock").parentElement?.className,
    ).not.toContain("hidden");

    // Returning to the editor keeps the same instance and its state.
    fireEvent.click(screen.getByTestId("go-editor"));
    expect(screen.getByTestId("editor-count").textContent).toBe("2");
    expect(screen.getByTestId("editor-mock")).toBe(mock);
    expect(mocks.editorMounts.value).toBe(1);
    act(() => {
      raf.step(600);
      raf.step(750);
      raf.step(900);
    });
    expect(layer.style.opacity).toBe("1");
    expect(editorSlot().style.height).toBe("0px");
    expect(editorSlide().style.transform).toBe("translateY(100%)");
  });

  it("settles at the final tab state after rapid toggling and stops rAF", async () => {
    render(<Harness initialTab={TABS.home} />);
    fireEvent.click(screen.getByTestId("go-editor"));
    await screen.findByTestId("editor-mock");
    act(() => {
      raf.step(0);
      raf.step(70);
    });
    fireEvent.click(screen.getByTestId("go-home"));
    fireEvent.click(screen.getByTestId("go-editor"));
    fireEvent.click(screen.getByTestId("go-drive"));
    fireEvent.click(screen.getByTestId("go-editor"));
    expect(raf.pending()).toBe(1);

    act(() => {
      for (let i = 1; i <= 12; i++) raf.step(70 + i * 40);
    });
    expect(raf.pending()).toBe(0);
    const layer = editorLayer();
    expect(layer.style.opacity).toBe("1");
    expect(layer.style.transform).toBe("translate3d(0, 0px, 0)");
    expect(editorSlot().style.height).toBe("0px");
    expect(editorSlide().style.transform).toBe("translateY(100%)");
    expect(layer).toHaveAttribute("aria-hidden", "false");
    expect(screen.getByTestId("editor-mock")).toBeTruthy();
    expect(mocks.editorMounts.value).toBe(1);

    fireEvent.click(screen.getByTestId("go-drive"));
    act(() => {
      raf.step(520);
      raf.step(670);
      raf.step(820);
    });
    expect(raf.pending()).toBe(0);
    expect(layer.style.opacity).toBe("0");
    expect(layer.style.visibility).toBe("hidden");
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide().style.transform).toBe("translateY(0%)");
    expect(await screen.findByTestId("drive-mock")).toBeTruthy();
    expect(layer).toHaveAttribute("aria-hidden", "true");
  });

  it("snaps to the final state without rAF under prefers-reduced-motion", async () => {
    stubMatchMedia(true);
    render(<Harness initialTab={TABS.home} />);
    fireEvent.click(screen.getByTestId("go-editor"));
    await screen.findByTestId("editor-mock");
    const layer = editorLayer();
    expect(raf.pending()).toBe(0);
    expect(layer.style.opacity).toBe("1");
    expect(layer.style.transform).toBe("translate3d(0, 0px, 0)");
    expect(editorSlot().style.height).toBe("0px");
    expect(editorSlide().style.transform).toBe("translateY(100%)");

    fireEvent.click(screen.getByTestId("go-home"));
    expect(raf.pending()).toBe(0);
    expect(layer.style.opacity).toBe("0");
    expect(layer.style.visibility).toBe("hidden");
    expect(editorSlot().style.height).toBe("98px");
    expect(editorSlide().style.transform).toBe("translateY(0%)");
  });
});
