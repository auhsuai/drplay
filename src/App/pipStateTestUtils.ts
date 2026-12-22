import { act, render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { expect, vi } from "vitest";
import { PIP_EVENTS, type PipStatePayload } from "../lib/pipWindow/shared";

export const RETARGET_TO_MAIN = "video_surface_retarget_to_main_cmd";
export const RETARGET_TO_PIP = "video_surface_retarget_to_pip_cmd";

export interface FakeTrack {
  id: string;
  title: string;
  artist: string;
  streamUrl: string;
  originalName: string;
  restoreDuration?: number;
}

export function fakeVideo(id = "video-1"): FakeTrack {
  return {
    id,
    title: "Video",
    artist: "Artist",
    streamUrl: "stream",
    originalName: "movie.mkv",
  };
}

export interface FakeTimeRanges {
  length: number;
  start: (index: number) => number;
  end: (index: number) => number;
}

export interface FakeAudio {
  getCurrentTime: () => number;
  getDuration: () => number;
  getCurrentTrackId: () => string | null;
  getVolume: () => number;
  isMuted: () => boolean;
  getBuffered: () => { buffered: FakeTimeRanges };
  on: () => () => void;
  seek: () => void;
  // Typed with the real parameter so the mock can record the level it was
  // handed (the PiP path must forward the payload it received).
  setVolume: (value: number) => void;
  toggleMute: () => boolean;
  pause: () => void;
  playTrack: () => Promise<void>;
}

export interface CapturedListen {
  (event: { payload: unknown }): void;
}

export const mocks = (() => {
  // Mutable engine state: `getVolume`/`isMuted` read it and `setVolume`/
  // `toggleMute` write it, like the real engine. A stateless fake could not
  // tell the level the caller ASKED for apart from the one that actually
  // landed — and the player-ui bus must announce the latter.
  const engine = { volume: 0.5, muted: false };

  // The ONE default IPC behaviour shared by every describe. Both surface
  // hand-offs RESOLVE `"retargeted"` because that is the only success the new
  // contract has: a bare `undefined` (the old default) is now an UNRESOLVED
  // outcome, which would send every pre-existing test down the failure path.
  // Everything else still resolves `undefined`, exactly as before.
  const defaultInvoke = (command: string): Promise<unknown> => {
    // Literals, not the module-scope constants: `vi.hoisted` runs before the
    // module body, so anything declared below it would be in TDZ here.
    if (command === "get_mpv_fallback_status") {
      return Promise.resolve({
        stage: "notInstalled",
        engine: "libmpv",
        pinnedVersion: "test",
      });
    }
    return Promise.resolve<unknown>(
      command === "video_surface_retarget_to_main_cmd" ||
        command === "video_surface_retarget_to_pip_cmd"
        ? "retargeted"
        : undefined,
    );
  };

  // Typed with the real call shape so `mock.calls[i][0]` is the command name:
  // the PiP entry tests assert invocation ORDER across several `invoke` calls
  // (mpv_spawn before the retarget), which requires reading the tuple.
  const invoke = vi.fn((...args: [command: string, args?: unknown]) =>
    defaultInvoke(args[0]),
  );

  // Mutable per-test player values: `isDownloading` is what the payload must
  // mirror, the track must be a VIDEO so enterPip's guard lets us in, and
  // `isPlaying` decides whether enterPip has to resume before handing over.
  // `currentTrack` is explicitly nullable: "no track selected" is a real state
  // the publisher has to represent (`trackId: null`).
  const initialPlayer: {
    isDownloading: boolean;
    isPlaying: boolean;
    currentTrack: {
      id: string;
      title: string;
      artist: string;
      streamUrl: string;
      originalName: string;
      restoreDuration?: number;
    } | null;
  } = {
    isDownloading: false,
    isPlaying: true,
    currentTrack: {
      id: "video-1",
      title: "Video",
      artist: "Artist",
      streamUrl: "stream",
      originalName: "movie.mkv",
    },
  };

  return {
    defaultInvoke,
    // Any describe that needs a clean slate uses this instead of `mockReset`,
    // so a per-test `mockImplementation` cannot leak while the default keeps
    // answering `"retargeted"` for the hand-offs.
    resetInvoke: (): void => {
      invoke.mockReset();
      invoke.mockImplementation((...args: [command: string]) =>
        defaultInvoke(args[0]),
      );
    },
    player: {
      value: initialPlayer,
    },
    // Hoisted so a test can assert enterPip's resume decision; an inline vi.fn()
    // in the mock factory would be a fresh function on every render.
    handleTogglePlay: vi.fn(),
    // `engine` is reset per test; `getBufferedImpl` is swapped by each test.
    audio: {
      engine,
      // Mutable engine readings for the duration-policy tests; other PiP
      // suites keep the historical constants via their own mocks.
      duration: 120,
      trackId: "video-1",
      getBufferedImpl: (): { buffered: FakeTimeRanges } => ({
        buffered: { length: 0, start: () => 0, end: () => 0 },
      }),
      seek: vi.fn(),
      // Same clamp the engine applies, so "0.42 in" and "0.42 read back" agree.
      setVolume: vi.fn((value: number) => {
        engine.volume = Math.min(1, Math.max(0, value));
      }),
      // Mirrors the real engine: flips the flag and returns the new state.
      toggleMute: vi.fn(() => {
        engine.muted = !engine.muted;
        return engine.muted;
      }),
      // The engine half of "Close pauses". `closePipToBackground` must reach
      // the same two writers the Play/Pause button does, so this spy is the
      // only way to tell a real pause from a store-only flag flip.
      pause: vi.fn(),
    },
    // The player-ui bus is the seam that carries volume changes typed in one
    // window to the sliders in another; App must announce PiP-driven writes
    // through it, so it is a spy rather than the real set-based bus.
    emitPlayerUi: vi.fn(),
    // Args are declared so assertions can read the captured call tuple; the
    // mock itself never sends anything, hence the explicit `void args`.
    emitTo: vi.fn((...args: [string, string, unknown?]) => {
      void args;
      return Promise.resolve();
    }),
    listenHandlers: new Map<string, CapturedListen>(),
    invoke,
    retryCurrentTrack: vi.fn(),
    // PlayerCommandContext is the only public seam that reaches enterPip; the
    // hook is stubbed to capture it (the real one only attaches keydown).
    commandContext: { value: null as Record<string, unknown> | null },
    openPip: vi.fn(() => Promise.resolve({ label: "pip" })),
    requestOwner: vi.fn(() => Promise.resolve(true)),
    closePip: vi.fn(() => Promise.resolve()),
    // The main window handle. `closePip` must NOT touch any of these: closing
    // the PiP window returns the video to a main window that stays exactly as
    // the user left it (possibly minimized, possibly behind other apps).
    mainWindow: {
      show: vi.fn(() => Promise.resolve()),
      unminimize: vi.fn(() => Promise.resolve()),
      setFocus: vi.fn(() => Promise.resolve()),
    },
    // Hoisted (not inline in the `./lib/pipWindow` factory) so a test can make
    // the liveness poller believe the PiP window vanished and drive the REAL
    // external-close recovery instead of a copy of it.
    isPipWindowOpen: vi.fn(() => Promise.resolve(true)),
  };
})();

export function bufferedRanges(ranges: Array<[number, number]>): {
  buffered: FakeTimeRanges;
} {
  return {
    buffered: {
      length: ranges.length,
      start: (index) => ranges[index]?.[0] ?? 0,
      end: (index) => ranges[index]?.[1] ?? 0,
    },
  };
}

export function statePayloads(): PipStatePayload[] {
  return mocks.emitTo.mock.calls
    .filter((call) => call[0] === "pip" && call[1] === PIP_EVENTS.state)
    .map((call) => call[2] as PipStatePayload);
}

export function lastStatePayload(): PipStatePayload {
  const payloads = statePayloads();
  const last = payloads[payloads.length - 1];
  if (last === undefined) throw new Error("expected a published pip-state");
  return last;
}

/**
 * Mount App and drive the ONE public seam that activates PiP (enterPip lives
 * on the player command context). Returns once the first pip-state publish has
 * happened, i.e. `isPipActive` is genuinely true — otherwise the action
 * handler would reject every action as "pip-action-ignored".
 */
export async function activatePip(): Promise<void> {
  const { default: App } = await import("./index");
  render(createElement(App));
  await waitFor(() => {
    expect(mocks.commandContext.value).not.toBeNull();
  });
  const context = mocks.commandContext.value;
  if (context === null) throw new Error("expected player command context");
  // enterPip is fire-and-forget (it awaits IPC); the explicit microtask flush
  // lets its first continuation run, and the waitFor below waits for the rest.
  await act(async () => {
    (context["enterPip"] as () => void)();
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(statePayloads().length).toBeGreaterThan(0);
  });
}
