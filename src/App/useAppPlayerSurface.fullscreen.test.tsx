// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const win = vi.hoisted(() => ({
  setFullscreen: vi.fn<(fullscreen: boolean) => Promise<void>>(),
  isFullscreen: vi.fn<() => Promise<boolean>>(),
  onResized: vi.fn(),
  onFocusChanged: vi.fn(),
  onScaleChanged: vi.fn(),
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => win }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve(undefined)),
  isTauri: () => false,
}));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../hooks/usePipController", () => ({
  usePipController: () => ({
    isPipActive: false,
    enterPip: vi.fn(),
    togglePip: vi.fn(),
  }),
}));
vi.mock("../hooks/useAppPlayerBindings", () => ({
  useAppPlayerBindings: () => ({
    stableHandleTogglePlay: vi.fn(),
    stableHandleNextTrack: vi.fn(),
    stableHandlePrevTrack: vi.fn(),
    stableHandleTogglePlayMode: vi.fn(),
    stableHandleSelectTrack: vi.fn(),
    onExpandNowPlaying: vi.fn(),
    stableHandleCloseNowPlaying: vi.fn(),
    stableHandleToggleFullscreen: vi.fn(),
    stableHandleExitFullscreen: vi.fn(),
    stableHandleToggleQueue: vi.fn(),
    stableHandleCloseQueue: vi.fn(),
    handlePlayTrack: vi.fn(),
  }),
}));
vi.mock("../ui/NowPlaying/hooks/useNowPlayingShortcuts", () => ({
  useNowPlayingShortcuts: vi.fn(),
}));
vi.mock("../player/usePlayerCommands", () => ({ usePlayerCommands: vi.fn() }));
vi.mock("../player/useFullscreenChrome", () => ({
  useFullscreenChrome: () => ({
    chromeVisible: true,
    revealChrome: vi.fn(),
    setMenuOpen: vi.fn(),
    chromeHoverHandlers: {},
  }),
}));
vi.mock("../player/useAutoHideCursor", () => ({
  useAutoHideCursor: () => ({ revealCursor: vi.fn() }),
}));
vi.mock("../player/useVideoContextMenu", () => ({
  useVideoContextMenu: vi.fn(),
}));
vi.mock("../player/useVideoMenu", () => ({
  useVideoMenu: () => ({ open: vi.fn(), isOpen: false }),
}));
vi.mock("../player/playerUiBus", () => ({ onPlayerUi: () => () => {} }));
vi.mock("../lib/AudioController", () => ({
  AudioController: {
    getInstance: () => ({
      getVolume: () => 1,
      isMuted: () => false,
      setVolume: vi.fn(),
      toggleMute: vi.fn(),
      seek: vi.fn(),
      pause: vi.fn(),
      playTrack: vi.fn(),
    }),
  },
}));

import { useAppPlayerSurface } from "./useAppPlayerSurface";
import { PLAYER_FULLSCREEN_STORAGE_KEY } from "../player/windowFullscreen";

function makeInput(fullscreen: boolean, setFullscreen: (v: boolean) => void) {
  return {
    activeTab: "home",
    currentTrack: null,
    isPlaying: false,
    isDownloading: false,
    isVideoActive: false,
    hasError: false,
    loadNonce: 0,
    handleTogglePlay: vi.fn(),
    handleNextTrack: vi.fn(),
    handlePrevTrack: vi.fn(),
    handleTogglePlayMode: vi.fn(),
    playerPlayTrack: vi.fn(),
    handleSetPlayMode: vi.fn(),
    isNowPlayingOpen: false,
    setIsNowPlayingOpen: vi.fn(),
    isPlayerFullscreen: fullscreen,
    setIsPlayerFullscreen: setFullscreen,
    isQueueOpen: false,
    setIsQueueOpen: vi.fn(),
  } as unknown as Parameters<typeof useAppPlayerSurface>[0];
}

beforeEach(() => {
  sessionStorage.clear();
  win.setFullscreen.mockReset().mockResolvedValue(undefined);
  win.isFullscreen.mockReset().mockResolvedValue(false);
  win.onResized.mockReset().mockResolvedValue(() => {});
  win.onFocusChanged.mockReset().mockResolvedValue(() => {});
  win.onScaleChanged.mockReset().mockResolvedValue(() => {});
});

afterEach(cleanup);

describe("useAppPlayerSurface fullscreen reload reconciliation", () => {
  it("does not apply a stale default false before the initial isFullscreen() resolves", async () => {
    sessionStorage.setItem(PLAYER_FULLSCREEN_STORAGE_KEY, "true");
    let resolveFullscreen: (value: boolean) => void = () => {};
    win.isFullscreen.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveFullscreen = resolve;
      }),
    );
    const setFullscreen = vi.fn();

    const { rerender } = renderHook(
      ({ full }: { full: boolean }) =>
        useAppPlayerSurface(makeInput(full, setFullscreen)),
      { initialProps: { full: true } },
    );
    expect(win.setFullscreen).not.toHaveBeenCalled();

    // Window truth arrives as fullscreen: no exit IPC is ever fired.
    await act(async () => {
      resolveFullscreen(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(win.setFullscreen).not.toHaveBeenCalled();
    expect(setFullscreen).not.toHaveBeenCalledWith(false);

    rerender({ full: true });
    expect(win.setFullscreen).not.toHaveBeenCalled();
  });

  it("adopts the window's real fullscreen true without applying false first", async () => {
    win.isFullscreen.mockResolvedValue(true);
    const setFullscreen = vi.fn();

    renderHook(() => useAppPlayerSurface(makeInput(false, setFullscreen)));
    expect(win.setFullscreen).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setFullscreen).toHaveBeenCalledWith(expect.any(Function));
    expect(win.setFullscreen).not.toHaveBeenCalled();
    // The lazy bootstrap reads the same seeded value on a real reload.
    expect(sessionStorage.getItem(PLAYER_FULLSCREEN_STORAGE_KEY)).toBe("false");
  });

  it("applies a real user fullscreen change after the initial sync and persists it", async () => {
    win.isFullscreen.mockResolvedValue(false);
    const setFullscreen = vi.fn();
    const { rerender } = renderHook(
      ({ full }: { full: boolean }) =>
        useAppPlayerSurface(makeInput(full, setFullscreen)),
      { initialProps: { full: false } },
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(win.setFullscreen).not.toHaveBeenCalled();

    rerender({ full: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(win.setFullscreen).toHaveBeenCalledWith(true);
    expect(sessionStorage.getItem(PLAYER_FULLSCREEN_STORAGE_KEY)).toBe("true");
  });
});
