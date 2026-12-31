// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useDriveStore } from "../store/driveStore";
import { usePlayerStore } from "../store/playerStore";
import { PLAYER_STOP_EVENT } from "./player/usePlayerLifecycle";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { SPORTS_ROOT_ID } from "../utils/sportsRoot";
import type { Track } from "../types";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { useHhpandaRootSync } from "./useHhpandaRootSync";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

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

describe("useHhpandaRootSync shared gate for sports", () => {
  it("injects and removes the sports root with the shared gate", async () => {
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

  it("moves out of the sports root and clears its trail when the gate turns off", async () => {
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [
        DRIVE_ROOT,
        { id: "sports", name: "Thể thao", source: "sports" },
      ],
      appRootFolder: "root-A",
      currentFolderId: SPORTS_ROOT_ID,
      currentFolderName: "Thể thao",
      folderHistory: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: SPORTS_ROOT_ID, name: "Thể thao" },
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

  it("falls back to the virtual root from a synthetic sports match folder when real roots remain", async () => {
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [
        DRIVE_ROOT,
        { id: "root-B", name: "Root B" },
        { id: "sports", name: "Thể thao", source: "sports" },
      ],
      appRootFolder: "root-A",
      currentFolderId: "sports-match:abc123",
      currentFolderName: "Home vs Away",
      folderHistory: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: SPORTS_ROOT_ID, name: "Thể thao" },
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
      expect(state.currentFolderId).toBe(VIRTUAL_ROOT_ID);
      expect(state.currentFolderName).toBe(VIRTUAL_ROOT_NAME);
      expect(state.appRootFolder).toBe("root-A");
      expect(state.rootFolders.map((root) => root.id)).toEqual([
        "root-A",
        "root-B",
      ]);
    });
    view.unmount();
  });

  it("stops a sports track, drops sports queue entries and sanitizes history on gate off", async () => {
    const sportsTrack: Track = {
      id: "sports-match:abc123",
      title: "Home vs Away",
      artist: "",
      streamUrl: "",
      source: "sports",
    };
    const driveTrack: Track = {
      id: "drive-1",
      title: "Song",
      artist: "",
      streamUrl: "",
    };
    setHhpandaGateEnabled(true);
    useDriveStore.setState({
      rootFolders: [DRIVE_ROOT],
      appRootFolder: "root-A",
      currentFolderId: "root-A",
      currentFolderName: "Root A",
      folderHistory: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: SPORTS_ROOT_ID, name: "Thể thao" },
        { id: "sports-match:abc123", name: "Home vs Away" },
      ],
    });
    const stopSpy = vi.fn();
    window.addEventListener(PLAYER_STOP_EVENT, stopSpy);
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    usePlayerStore.setState({
      currentTrack: sportsTrack,
      originalQueue: [driveTrack, sportsTrack],
      playbackQueue: [sportsTrack, driveTrack],
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      const state = usePlayerStore.getState();
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(state.originalQueue.map((track) => track.id)).toEqual([
        "drive-1",
      ]);
      expect(state.playbackQueue.map((track) => track.id)).toEqual([
        "drive-1",
      ]);
      expect(useDriveStore.getState().folderHistory).toEqual([
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      ]);
    });
    window.removeEventListener(PLAYER_STOP_EVENT, stopSpy);
    view.unmount();
  });
});
