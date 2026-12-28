// @vitest-environment jsdom
import {
  SESSION_STORAGE_KEY,
  QUEUE_STORAGE_KEY,
  makeTrack,
  makeHook,
  flushMicrotasks,
} from "./testUtils";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../../store/playerStore";
import type { Track } from "../../../types";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { mockedGet } from "./testUtils";

function makeHhpandaTrack(ep: string): Track {
  return {
    id: `hhpanda:show-a:${ep}`,
    title: `Tập ${ep}`,
    artist: "Vietsub",
    streamUrl: "",
    source: "hhpanda",
    originalName: `Tập ${ep}.mp4`,
    hhpanda: {
      slug: "show-a",
      ep,
      sources: [{ sv: 1, postId: "101", href: "https://hhpanda.st/a" }],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(false);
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

describe("usePlayerSession restore — HHPanda gate guard", () => {
  it("skips a saved HHPanda session entirely when the gate is off", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        track: makeHhpandaTrack("tap-1"),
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

  it("keeps Drive restore but filters HHPanda tracks out of the queue", async () => {
    const driveTrack = makeTrack("t1", "q1");
    const hhpandaTrack = makeHhpandaTrack("tap-1");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: driveTrack, time: 5, duration: 100 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) {
        return Promise.resolve([driveTrack, hhpandaTrack]);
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
});
