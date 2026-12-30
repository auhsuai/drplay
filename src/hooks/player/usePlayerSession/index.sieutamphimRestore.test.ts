// @vitest-environment jsdom
import {
  SESSION_STORAGE_KEY,
  QUEUE_STORAGE_KEY,
  makeTrack,
  makeHook,
  flushMicrotasks,
  mockedGet,
} from "./testUtils";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { usePlayerStore } from "../../../store/playerStore";
import type { Track } from "../../../types";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { __resetStpPlaybackForTests } from "../../../utils/sieutamphimPlayback";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/v2/sid-1/video.mp4";

function makeStpTrack(ep: string): Track {
  return {
    id: `stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:${ep}`,
    title: `Tập ${ep}`,
    artist: "hx",
    streamUrl: "",
    source: "sieutamphim",
    originalName: `Tập ${ep}.mp4`,
    stp: {
      slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep,
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(false);
  __resetStpPlaybackForTests();
  vi.mocked(invoke).mockImplementation((command: string) => {
    if (command === "video_source_2_open_stream") {
      return Promise.resolve({
        url: STREAM_URL,
        engine: "hx",
        server: "hx",
        quality: "1080p",
      });
    }
    return Promise.resolve(undefined);
  });
  mockedGet.mockResolvedValue(undefined);
  vi.mocked(usePlayerStore.getState).mockReturnValue({
    currentTrack: null,
    isDownloading: false,
  } as unknown as ReturnType<typeof usePlayerStore.getState>);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("usePlayerSession restore — SieuTamPhim shared gate guard", () => {
  it("skips a saved stp session when the gate is off", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        track: makeStpTrack("1"),
        time: 12,
        duration: 240,
      }),
    );
    const { setCurrentTrack, setOriginalQueue, setPlaybackQueue, onHydrated } =
      makeHook();
    await flushMicrotasks();
    expect(setCurrentTrack).not.toHaveBeenCalled();
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(onHydrated).toHaveBeenCalledTimes(1);
  });

  it("keeps Drive restore but filters stp tracks out of the queue when gate is off", async () => {
    const driveTrack = makeTrack("t1", "q1");
    const stpTrack = makeStpTrack("1");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: driveTrack, time: 5, duration: 100 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) {
        return Promise.resolve([driveTrack, stpTrack]);
      }
      return Promise.resolve(undefined);
    });
    const { setCurrentTrack, setOriginalQueue, setPlaybackQueue } = makeHook();
    await flushMicrotasks();
    expect(setCurrentTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
    );
    expect(
      (setOriginalQueue.mock.calls[0]?.[0] as Track[]).map((t) => t.id),
    ).toEqual(["t1"]);
    expect(
      (setPlaybackQueue.mock.calls[0]?.[0] as Track[]).map((t) => t.id),
    ).toEqual(["t1"]);
  });

  it("re-opens the stp stream on restore when the shared gate is on", async () => {
    setHhpandaGateEnabled(true);
    const stpTrack = makeStpTrack("1");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: stpTrack, time: 12, duration: 240 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve([stpTrack]);
      return Promise.resolve(undefined);
    });
    const { setCurrentTrack } = makeHook();
    for (let i = 0; i < 12; i += 1) {
      await flushMicrotasks();
    }
    expect(mockedGet).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("video_source_2_open_stream", {
      showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep: "1",
      server: null,
      quality: null,
    });
    expect(setCurrentTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:1",
        streamUrl: STREAM_URL,
        restoreTime: 12,
      }),
    );
  });

  it("does not invoke open_stream on restore when the shared gate is off", async () => {
    const stpTrack = makeStpTrack("1");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: stpTrack, time: 12, duration: 240 }),
    );
    const { setCurrentTrack } = makeHook();
    for (let i = 0; i < 12; i += 1) {
      await flushMicrotasks();
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(setCurrentTrack).not.toHaveBeenCalled();
  });
});
