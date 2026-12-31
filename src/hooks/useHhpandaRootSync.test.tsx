// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useDriveStore } from "../store/driveStore";
import { usePlayerStore } from "../store/playerStore";
import { PLAYER_STOP_EVENT } from "./player/usePlayerLifecycle";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { HHPANDA_ROOT_ID, hhpandaShowFolderId } from "../utils/hhpandaRoot";
import type { Track } from "../types";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { useHhpandaRootSync } from "./useHhpandaRootSync";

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
  localStorage.clear();
  useDriveStore.setState({
    rootFolders: [],
    appRootFolder: null,
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
  });
});

describe("useHhpandaRootSync", () => {
  it("injects the HHPanda root when the gate turns on and removes it when off", async () => {
    useDriveStore.setState({
      rootFolders: [{ id: "root-A", name: "Root A" }],
      appRootFolder: "root-A",
      currentFolderId: VIRTUAL_ROOT_ID,
      currentFolderName: VIRTUAL_ROOT_NAME,
    });
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    expect(useDriveStore.getState().rootFolders.map((r) => r.id)).toEqual([
      "root-A",
    ]);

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

  it("does not inject the root while logged out", () => {
    setHhpandaGateEnabled(true);
    const view = renderHook(() => {
      useHhpandaRootSync(false);
    });
    expect(useDriveStore.getState().rootFolders).toEqual([]);
    view.unmount();
  });

  it("navigates back to the single root and clears hhpanda breadcrumbs when the gate turns off", async () => {
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [
        { id: "root-A", name: "Root A" },
        { id: "hhpanda", name: "HHPanda", source: "hhpanda" },
      ],
      appRootFolder: "root-A",
      currentFolderId: hhpandaShowFolderId("tien-nghich"),
      currentFolderName: "Tiên Nghịch",
      folderHistory: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: "hhpanda", name: "HHPanda" },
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

  it("falls back to the virtual root with multiple remaining roots", async () => {
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [
        { id: "root-A", name: "Root A" },
        { id: "root-B", name: "Root B" },
        { id: "hhpanda", name: "HHPanda", source: "hhpanda" },
      ],
      appRootFolder: "root-A",
      currentFolderId: HHPANDA_ROOT_ID,
      currentFolderName: "HHPanda",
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
      expect(state.folderHistory).toEqual([]);
      expect(state.rootFolders.map((root) => root.id)).toEqual([
        "root-A",
        "root-B",
      ]);
      expect(state.appRootFolder).toBe("root-A");
    });
    view.unmount();
  });

  it("stops playback and clears HHPanda queues when the gate turns off", async () => {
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
    useDriveStore.setState({
      rootFolders: [
        { id: "root-A", name: "Root A" },
        { id: "hhpanda", name: "HHPanda", source: "hhpanda" },
      ],
      appRootFolder: "root-A",
      currentFolderId: "root-A",
      currentFolderName: "Root A",
    });
    const stopSpy = vi.fn();
    window.addEventListener(PLAYER_STOP_EVENT, stopSpy);
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });

    // Case 1: HHPanda is current → player-stop teardown runs.
    usePlayerStore.setState({
      currentTrack: hhpandaTrack,
      originalQueue: [driveTrack, hhpandaTrack],
      playbackQueue: [driveTrack, hhpandaTrack],
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(stopSpy).toHaveBeenCalledTimes(1);
    });
    window.removeEventListener(PLAYER_STOP_EVENT, stopSpy);

    // Case 2: non-HHPanda current → HHPanda entries are pruned from queues.
    act(() => {
      setHhpandaGateEnabled(true);
    });
    usePlayerStore.setState({
      currentTrack: driveTrack,
      originalQueue: [driveTrack, hhpandaTrack],
      playbackQueue: [hhpandaTrack, driveTrack],
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      const state = usePlayerStore.getState();
      expect(state.originalQueue.map((t) => t.id)).toEqual(["drive-1"]);
      expect(state.playbackQueue.map((t) => t.id)).toEqual(["drive-1"]);
    });
    usePlayerStore.setState({
      currentTrack: null,
      originalQueue: [],
      playbackQueue: [],
    });
    view.unmount();
  });

  it("gates off cleanly when HHPanda was the only root", async () => {
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [{ id: "hhpanda", name: "HHPanda", source: "hhpanda" }],
      appRootFolder: HHPANDA_ROOT_ID,
      currentFolderId: hhpandaShowFolderId("tien-nghich"),
      currentFolderName: "Tiên Nghịch",
      folderHistory: [{ id: "hhpanda", name: "HHPanda" }],
    });
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      const state = useDriveStore.getState();
      expect(state.rootFolders).toEqual([]);
      expect(state.appRootFolder).toBeNull();
      expect(state.currentFolderId).toBe(ROOT_FOLDER_ID);
      expect(state.currentFolderName).toBe(MY_DRIVE_TAB);
      expect(state.folderHistory).toEqual([]);
    });
    view.unmount();
  });
});
