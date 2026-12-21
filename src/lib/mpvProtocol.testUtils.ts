import { vi } from "vitest";
import type { MpvEventCallbacks } from "./mpvProtocol";

export function makeCb(): MpvEventCallbacks {
  return {
    onTimeUpdate: vi.fn(),
    onDuration: vi.fn(),
    onPauseChange: vi.fn(),
    onBuffering: vi.fn(),
    onCacheState: vi.fn(),
    onFileLoaded: vi.fn(),
    onPlaybackRestart: vi.fn(),
    onEndFile: vi.fn(),
    onEngineClosed: vi.fn(),
    onMalformed: vi.fn(),
  };
}
