// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useDriveStore } from "../store/driveStore";
import { usePlayerStore } from "../store/playerStore";
import { PLAYER_STOP_EVENT } from "./player/usePlayerLifecycle";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { hhpandaShowFolderId } from "../utils/hhpandaRoot";
import {
  STP_ROOT_ID,
  stpShowFolderId,
} from "../utils/sieutamphimRoot";
import type { Track } from "../types";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { useHhpandaRootSync } from "./useHhpandaRootSync";
import {
  __resetStpPlaybackForTests,
  getCurrentStpPlayback,
  resolveStpPlaybackSource,
} from "../utils/sieutamphimPlayback";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const DRIVE_ROOT = { id: "root-A", name: "Root A" };

beforeEach(() => {
  localStorage.clear();
  useDriveStore.setState({
    rootFolders: [],
    appRootFolder: null,
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
  });
});

afterEach(() => {
  invokeMock.mockReset();
  __resetStpPlaybackForTests();
  localStorage.clear();
  useDriveStore.setState({
    rootFolders: [],
    appRootFolder: null,
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
  });
  usePlayerStore.setState({
    currentTrack: null,
    originalQueue: [],
    playbackQueue: [],
  });
});

describe("useHhpandaRootSync shared gate for sieutamphim", () => {
  it("injects both HHPanda and SieuTamPhim roots when the gate turns on", async () => {
    useDriveStore.setState({
      rootFolders: [DRIVE_ROOT],
      appRootFolder: "root-A",
      currentFolderId: VIRTUAL_ROOT_ID,
      currentFolderName: VIRTUAL_ROOT_NAME,
    });
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    act(() => {
      setHhpandaGateEnabled(true);
    });
    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders.map((r) => r.id)).toEqual([
        "root-A",
        "hhpanda",
        "sieutamphim",
        "sports",
        "source3",
      ]);
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders.map((r) => r.id)).toEqual([
        "root-A",
      ]);
    });
    view.unmount();
  });

  it("moves out of a stp show folder and clears both synthetic trails when the gate turns off", async () => {
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [
        DRIVE_ROOT,
        { id: "hhpanda", name: "HHPanda", source: "hhpanda" },
        { id: "sieutamphim", name: "Siêu Tầm Phim", source: "sieutamphim" },
      ],
      appRootFolder: "root-A",
      currentFolderId: stpShowFolderId("show-a"),
      currentFolderName: "Show A",
      folderHistory: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: STP_ROOT_ID, name: "Siêu Tầm Phim" },
      ],
    });
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      const state = useDriveStore.getState();
      expect(state.currentFolderId).toBe("root-A");
      expect(state.currentFolderName).toBe("Root A");
      expect(state.folderHistory).toEqual([]);
      expect(state.rootFolders.map((root) => root.id)).toEqual(["root-A"]);
      expect(state.appRootFolder).toBe("root-A");
    });
    view.unmount();
  });

  it("falls back to the virtual root from the stp root when real roots remain", async () => {
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [
        DRIVE_ROOT,
        { id: "root-B", name: "Root B" },
        { id: "sieutamphim", name: "Siêu Tầm Phim", source: "sieutamphim" },
      ],
      appRootFolder: "root-A",
      currentFolderId: STP_ROOT_ID,
      currentFolderName: "Siêu Tầm Phim",
      folderHistory: [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }],
    });
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      const state = useDriveStore.getState();
      expect(state.currentFolderId).toBe(VIRTUAL_ROOT_ID);
      expect(state.currentFolderName).toBe(VIRTUAL_ROOT_NAME);
      expect(state.rootFolders.map((root) => root.id)).toEqual([
        "root-A",
        "root-B",
      ]);
    });
    view.unmount();
  });

  it("drops/stop stp tracks in the player when the gate turns off", async () => {
    const stpTrack: Track = {
      id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:1",
      title: "Tập 1",
      artist: "",
      streamUrl: "",
      source: "sieutamphim",
      stp: {
        slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
        ep: "1",
        servers: ["hx"],
        hasHx: true,
        hasKp: false,
      },
    };
    const hhpandaTrack: Track = {
      id: "hhpanda:show-a:tap-1",
      title: "Tập 1",
      artist: "",
      streamUrl: "",
      source: "hhpanda",
    };
    const driveTrack: Track = {
      id: "drive-1",
      title: "Song",
      artist: "",
      streamUrl: "",
    };
    const stopSpy = vi.fn();
    window.addEventListener(PLAYER_STOP_EVENT, stopSpy);
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [DRIVE_ROOT],
      appRootFolder: "root-A",
      currentFolderId: "root-A",
      currentFolderName: "Root A",
    });
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });

    usePlayerStore.setState({
      currentTrack: stpTrack,
      originalQueue: [driveTrack, stpTrack, hhpandaTrack],
      playbackQueue: [driveTrack, stpTrack, hhpandaTrack],
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(stopSpy).toHaveBeenCalledTimes(1);
    });

    act(() => {
      setHhpandaGateEnabled(true);
    });
    usePlayerStore.setState({
      currentTrack: driveTrack,
      originalQueue: [driveTrack, stpTrack, hhpandaTrack],
      playbackQueue: [stpTrack, driveTrack, hhpandaTrack],
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      const state = usePlayerStore.getState();
      expect(state.originalQueue.map((t) => t.id)).toEqual(["drive-1"]);
      expect(state.playbackQueue.map((t) => t.id)).toEqual(["drive-1"]);
    });
    window.removeEventListener(PLAYER_STOP_EVENT, stopSpy);
    view.unmount();
  });

  it("releases the live stp relay session and filters queues when the gate turns off mid-episode", async () => {
    const streamUrl =
      "http://127.0.0.1:45678/stream/cap-1/v2/sid-1/video.mp4";
    invokeMock.mockResolvedValue({
      url: streamUrl,
      engine: "hx",
      server: "hx",
      quality: "1080",
    });
    const stpTrack: Track = {
      id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:1",
      title: "Tập 1",
      artist: "",
      streamUrl: "",
      source: "sieutamphim",
      stp: {
        slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
        ep: "1",
        servers: ["hx"],
        hasHx: true,
        hasKp: false,
      },
    };
    const hhpandaTrack: Track = {
      id: "hhpanda:show-a:tap-1",
      title: "Tập 1",
      artist: "",
      streamUrl: "",
      source: "hhpanda",
    };
    const driveTrack: Track = {
      id: "drive-1",
      title: "Song",
      artist: "",
      streamUrl: "",
    };
    setHhpandaGateEnabled(true);
    await resolveStpPlaybackSource(stpTrack);
    expect(getCurrentStpPlayback()?.url).toBe(streamUrl);

    const stopSpy = vi.fn();
    window.addEventListener(PLAYER_STOP_EVENT, stopSpy);
    useDriveStore.setState({
      rootFolders: [DRIVE_ROOT],
      appRootFolder: "root-A",
      currentFolderId: "root-A",
      currentFolderName: "Root A",
    });
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    usePlayerStore.setState({
      currentTrack: stpTrack,
      originalQueue: [driveTrack, stpTrack, hhpandaTrack],
      playbackQueue: [stpTrack, driveTrack, hhpandaTrack],
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(getCurrentStpPlayback()).toBeNull();
      expect(usePlayerStore.getState().originalQueue.map((t) => t.id)).toEqual([
        "drive-1",
      ]);
      expect(usePlayerStore.getState().playbackQueue.map((t) => t.id)).toEqual([
        "drive-1",
      ]);
    });
    expect(invokeMock).toHaveBeenCalledWith("video_source_2_close_stream", {
      url: streamUrl,
    });
    window.removeEventListener(PLAYER_STOP_EVENT, stopSpy);
    view.unmount();
  });

  it("sanitizes breadcrumb history containing both synthetic trees", async () => {
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [DRIVE_ROOT],
      appRootFolder: "root-A",
      currentFolderId: "root-A",
      currentFolderName: "Root A",
      folderHistory: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: "hhpanda-show:x", name: "X" },
        { id: STP_ROOT_ID, name: "Siêu Tầm Phim" },
        { id: hhpandaShowFolderId("y"), name: "Y" },
        { id: stpShowFolderId("z"), name: "Z" },
      ],
    });
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(useDriveStore.getState().folderHistory).toEqual([
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      ]);
    });
    view.unmount();
  });
});
