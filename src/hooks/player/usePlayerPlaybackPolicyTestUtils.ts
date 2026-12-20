import { renderHook } from "@testing-library/react";
import { vi } from "vitest";
import type { Track } from "../../types";
import { usePlayerPlaybackPolicy } from "./usePlayerPlaybackPolicy";

const invokeMock = vi.hoisted(() => vi.fn());

export { invokeMock };

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

// R2.3: these are the policy tests MOVED out of PlayerBar.test.tsx —
// mark-broken, storm guard, repeat-one replay, errorInfo writes, storm banner
// cooldown and R2.1 identity filtering. They now exercise the hook directly
// (no UI render needed); PlayerBar's suite keeps only render/display/bridge/
// manual-callback tests.
const { fakeController } = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const fakeController = {
    on: vi.fn(),
    playTrack: vi.fn(),
    _handlers: {} as Record<string, Handler[]>,
    _emit(event: string, payload?: unknown) {
      for (const h of fakeController._handlers[event] ?? []) h(payload);
    },
  };
  return { fakeController };
});

export { fakeController };

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => fakeController },
}));

export function installFakeOn() {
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

export function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "Song",
    artist: "Artist",
    streamUrl: "/drive-stream/track-1",
    ...overrides,
  };
}

export function renderPolicy(onNextTrack = vi.fn()) {
  const view = renderHook(() => {
    usePlayerPlaybackPolicy({ onNextTrack });
  });
  return { ...view, onNextTrack };
}

export const FORMAT_ERROR = {
  message: "File lỗi định dạng, đang bỏ qua...",
  code: "format_error",
};

export const NETWORK_ERROR = {
  message: "Mạng không ổn định, đang thử lại...",
  code: "network_interrupted",
};

export const ENGINE_CLOSED_ERROR = {
  message: "Trình phát đã dừng đột ngột, đang thử lại...",
  code: "engine_closed",
};
