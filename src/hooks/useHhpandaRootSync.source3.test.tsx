// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useDriveStore } from "../store/driveStore";
import { usePlayerStore } from "../store/playerStore";
import { PLAYER_STOP_EVENT } from "./player/usePlayerLifecycle";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import type { Track } from "../types";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { useHhpandaRootSync } from "./useHhpandaRootSync";
import {
  __resetSource3PlaybackForTests,
  getCurrentSource3Playback,
  resolveSource3PlaybackSource,
  SOURCE3_CLOSE_STREAM_COMMAND,
} from "../utils/source3Playback";
import {
  SOURCE3_ROOT_ID,
  source3EpisodeId,
} from "../utils/source3Root";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";
const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/v3/sid-1/entry.m3u8";

function makeTrack(): Track {
  return {
    id: source3EpisodeId(SHOW_ID, EPISODE_ID),
    title: "Tập 11",
    artist: "KK - Vietsub",
    streamUrl: "",
    source: "source3",
    source3: {
      showId: SHOW_ID,
      episodeId: EPISODE_ID,
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    },
  };
}

beforeEach(() => {
  invokeMock.mockReset();
  localStorage.clear();
  __resetSource3PlaybackForTests();
  useDriveStore.setState({
    rootFolders: [],
    appRootFolder: null,
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
  });
});

afterEach(() => {
  __resetSource3PlaybackForTests();
  localStorage.clear();
  useDriveStore.setState({
    rootFolders: [],
    appRootFolder: null,
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
  });
  usePlayerStore.setState({ currentTrack: null, originalQueue: [], playbackQueue: [] });
});

describe("useHhpandaRootSync source3 gate cleanup", () => {
  it("stops source3 playback, releases its relay session, filters queues and sanitizes history", async () => {
    setHhpandaGateEnabled(true);
    invokeMock.mockImplementation((command: string) => {
      if (command === "video_source_3_open_stream") {
        return Promise.resolve({ url: STREAM_URL, engine: "hls" });
      }
      if (command === SOURCE3_CLOSE_STREAM_COMMAND) return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    const track = makeTrack();
    await resolveSource3PlaybackSource(track);
    expect(getCurrentSource3Playback()).not.toBeNull();

    useDriveStore.setState({
      rootFolders: [
        { id: "root-A", name: "Root A" },
        { id: SOURCE3_ROOT_ID, name: "Video source 3", source: "source3" },
      ],
      appRootFolder: "root-A",
      currentFolderId: VIRTUAL_ROOT_ID,
      currentFolderName: VIRTUAL_ROOT_NAME,
      folderHistory: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: SOURCE3_ROOT_ID, name: "Video source 3" },
      ],
    });
    const driveTrack: Track = {
      id: "drive-1",
      title: "Song",
      artist: "",
      streamUrl: "",
    };
    const stopSpy = vi.fn();
    window.addEventListener(PLAYER_STOP_EVENT, stopSpy);
    const view = renderHook(() => {
      useHhpandaRootSync(true);
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [driveTrack, track],
      playbackQueue: [track, driveTrack],
    });
    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      const state = usePlayerStore.getState();
      expect(getCurrentSource3Playback()).toBeNull();
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(state.originalQueue.map((entry) => entry.id)).toEqual(["drive-1"]);
      expect(state.playbackQueue.map((entry) => entry.id)).toEqual(["drive-1"]);
      expect(useDriveStore.getState().folderHistory).toEqual([
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      ]);
      expect(useDriveStore.getState().rootFolders.map((root) => root.id)).toEqual([
        "root-A",
      ]);
    });
    expect(
      invokeMock.mock.calls.some(
        ([command, args]) =>
          command === SOURCE3_CLOSE_STREAM_COMMAND &&
          (args as { url?: string } | undefined)?.url === STREAM_URL,
      ),
    ).toBe(true);
    window.removeEventListener(PLAYER_STOP_EVENT, stopSpy);
    view.unmount();
  });
});
