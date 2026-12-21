import { render, screen } from "@testing-library/react";
import { vi } from "vitest";
import type { Track } from "../../types";
import type { AudioController } from "../../lib/AudioController";
import { SeekBar } from "./SeekBar";

type Handler = (payload: unknown) => void;

export interface FakeController {
  on: ReturnType<typeof vi.fn>;
  getDuration: ReturnType<typeof vi.fn>;
  getCurrentTime: ReturnType<typeof vi.fn>;
  getBuffered: ReturnType<typeof vi.fn>;
  seek: ReturnType<typeof vi.fn>;
  _handlers: Record<string, Handler[]>;
  _emit(event: string, payload?: unknown): void;
}

export function installFakeOn(fakeController: FakeController): void {
  fakeController.on.mockImplementation(
    (event: string, handler: (payload: unknown) => void) => {
      (fakeController._handlers[event] ??= []).push(handler);
      return () => {
        fakeController._handlers[event] = (
          fakeController._handlers[event] ?? []
        ).filter((h) => h !== handler);
      };
    },
  );
}

export function setBuffered(
  fakeController: FakeController,
  ranges: Array<[number, number]>,
  duration = 1000,
  currentTime = 10,
) {
  fakeController.getBuffered.mockReturnValue({
    duration,
    currentTime,
    buffered: {
      length: ranges.length,
      start: (i: number) => ranges[i]?.[0] ?? 0,
      end: (i: number) => ranges[i]?.[1] ?? 0,
    } as TimeRanges,
  });
}

export function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "Song",
    artist: "Artist",
    streamUrl: "/drive-stream/track-1",
    ...overrides,
  };
}

export interface RenderSeekBarOverrides {
  track?: Track | null;
  audio?: AudioController;
  active?: boolean;
  variant?: "default" | "top";
  showClocks?: boolean;
  clockClassName?: string;
}

export function renderSeekBar(
  fakeController: FakeController,
  overrides: RenderSeekBarOverrides = {},
) {
  return render(
    <SeekBar
      currentTrack={makeTrack()}
      audio={fakeController as unknown as AudioController}
      {...overrides}
    />,
  );
}

export function mockBarRect() {
  const bar = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
  const rect = {
    left: 0,
    right: 200,
    top: 0,
    bottom: 10,
    width: 200,
    height: 10,
    x: 0,
    y: 0,
    toJSON: () => {},
  } as DOMRect;
  vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
  return bar;
}
