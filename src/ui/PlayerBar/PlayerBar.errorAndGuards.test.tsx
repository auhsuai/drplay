// @vitest-environment jsdom
import { makeTrack, renderPlayer, __hoisted } from "./playerBarTestUtils";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { PlayerBar } from "./PlayerBar";
import en from "../../locales/en/translation.json";
import type { PlayerBarProps } from "./types";
import { usePlayerStore } from "../../store/playerStore";
import { DEBUG_EVENTS } from "../debug/debugEvents";
import { guardAllowsAutoAdvance, noteFormatError, resetAdvanceGuard } from "../../utils/playerError";
const { fakeController } = __hoisted();

describe("PlayerBar error surface shared with the full-screen view (P2-12-6)", () => {
  it("reads the shared store error back into the banner (debug/store writes surface identically)", () => {
    renderPlayer();
    expect(screen.queryByText(en.player.format_error)).toBeNull();

    act(() => {
      usePlayerStore.getState().setErrorInfo({
        code: "format_error",
        message: "File lỗi định dạng, đang bỏ qua...",
      });
    });

    expect(screen.getByText(en.player.format_error)).toBeTruthy();
  });

  it("engine_closed renders its OWN translated copy, not the network one", () => {
    // Guards the code -> translation mapping in ErrorToast: without a branch
    // for engine_closed it would silently fall back to the raw Vietnamese
    // engine message instead of the localized player copy.
    renderPlayer();
    expect(screen.queryByText(en.player.engine_closed)).toBeNull();

    act(() => {
      usePlayerStore.getState().setErrorInfo({
        code: "engine_closed",
        message: "Không phát được bài hát này, hãy thử lại.",
      });
    });

    expect(screen.getByText(en.player.engine_closed)).toBeTruthy();
    expect(screen.queryByText(en.player.network_interrupted)).toBeNull();
  });
});


describe("PlayerBar debug player-error trigger (DEV only)", () => {
  const NETWORK_ERROR_TEXT = en.player.network_interrupted;

  it("shows the error banner when PLAYER_ERROR fires with a mapped code", () => {
    renderPlayer();
    expect(screen.queryByText(NETWORK_ERROR_TEXT)).toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.PLAYER_ERROR, {
          detail: {
            code: "network_interrupted",
            message: "Mạng không ổn định, đang thử lại...",
          },
        }),
      );
    });

    expect(screen.getByText(NETWORK_ERROR_TEXT)).toBeTruthy();
  });

  it("falls back to the raw message for an unmapped code", () => {
    renderPlayer();
    const rawMessage = "some unexpected failure";

    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.PLAYER_ERROR, {
          detail: { code: "unknown_code", message: rawMessage },
        }),
      );
    });

    expect(screen.getByText(rawMessage)).toBeTruthy();
  });

  it("format_error renders the banner WITHOUT marking the track broken or tripping the storm guard", () => {
    usePlayerStore.setState({ currentTrack: makeTrack(), brokenTrackIds: [] });
    renderPlayer();

    const dispatchFormatError = () => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(DEBUG_EVENTS.PLAYER_ERROR, {
            detail: {
              code: "format_error",
              message: "File lỗi định dạng, đang bỏ qua...",
            },
          }),
        );
      });
    };

    dispatchFormatError();
    expect(screen.getByText(en.player.format_error)).toBeTruthy();
    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");

    // 3 format_error dispatches through the debug channel — the storm
    // threshold — must NOT block auto-advance: the debug listener only sets
    // errorInfo, it never runs the audio.on("error") policy (now owned by
    // usePlayerPlaybackPolicy — its suite exercises the advance decision).
    dispatchFormatError();
    dispatchFormatError();
    expect(screen.queryByText(en.player.advance_stopped)).toBeNull();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");
  });

  it("does not crash when PLAYER_ERROR fires after unmount (listener cleaned up)", () => {
    const { unmount } = renderPlayer();
    unmount();

    expect(() => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(DEBUG_EVENTS.PLAYER_ERROR, {
            detail: { code: "format_error", message: "x" },
          }),
        );
      });
    }).not.toThrow();
  });
});


describe("PlayerBar manual transport actions reset the storm guard (Fix I parity)", () => {
  // R2.3: the engine-event policy tests (mark-broken, storm counting, the
  // advance decision, banner cooldown) moved to usePlayerPlaybackPolicy.test.ts.
  // What stays here is the UI-side parity contract: every MANUAL transport
  // entry point (button/keyboard) resets the shared guard at its wrapper, and
  // the reset clears the storm banner immediately (resetAdvanceGuard owns
  // that, shared with the moved policy).
  function tripAdvanceGuard(): void {
    resetAdvanceGuard();
    const now = Date.now();
    noteFormatError(now);
    noteFormatError(now);
    noteFormatError(now);
  }

  beforeEach(() => {
    usePlayerStore.setState({
      currentTrack: makeTrack(),
      isPlaying: true,
      brokenTrackIds: [],
    });
  });

  afterEach(() => {
    usePlayerStore.setState({
      currentTrack: null,
      isPlaying: false,
      brokenTrackIds: [],
    });
    vi.useRealTimers();
  });

  it("Fix I: manual retry (nút phát giữa khi đang có lỗi) reset guard", () => {
    usePlayerStore.setState({
      errorInfo: { code: "format_error", message: "boom" },
    });
    renderPlayer();

    tripAdvanceGuard();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(false);

    // Nút trung tâm khi hasError → onRetry (retryCurrentTrack — replay, không
    // đọc lại restore time). Query theo aria-label (bền vững theo thứ tự DOM).
    const centerButton = screen.getByRole("button", { name: en.player.play });
    fireEvent.click(centerButton);
    expect(fakeController.playTrack).toHaveBeenCalledTimes(1);
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
  });

  it("F8-3: manual retry clears the storm banner through the shared guard reset", () => {
    renderPlayer();

    tripAdvanceGuard();
    act(() => {
      usePlayerStore.setState({
        errorInfo: {
          code: "advance_stopped",
          message: "Drive is overloaded or locked — auto-playback paused.",
        },
      });
    });
    expect(screen.getByText(en.player.advance_stopped)).toBeTruthy();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(false);

    // The retry button is the manual transport entry point now that keyboard
    // handling lives in the player command registry (its suite covers the
    // keyboard-path guard reset).
    const centerButton = screen.getByRole("button", { name: en.player.play });
    fireEvent.click(centerButton);

    expect(screen.queryByText(en.player.advance_stopped)).toBeNull();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
  });
});


describe("R3.5 — PlayerBar is observe-only (bridge effect removed)", () => {
  // The old bridge turned isPlaying/currentTrack/loadNonce prop changes into
  // engine commands. It is gone: every engine command now originates from the
  // intent layer at its commit point (usePlayerTrackPlayback / usePlayer).
  // These rerenders prove the UI no longer issues a second playTrack/pause per
  // flow (double-invocation guard) — restore-resume hint coverage moved to the
  // intent-layer tests.
  const props = (
    isPlaying: boolean,
    currentTrack: Track,
    loadNonce?: number,
  ): PlayerBarProps => ({
    currentTrack,
    isPlaying,
    ...(loadNonce !== undefined ? { loadNonce } : {}),
    onTogglePlay: vi.fn(),
    onNextTrack: vi.fn(),
    onPrevTrack: vi.fn(),
    playMode: "normal",
    onTogglePlayMode: vi.fn(),
    onExpandNowPlaying: vi.fn(),
    onSelectTrack: vi.fn(),
    isQueueOpen: false,
    onToggleQueue: vi.fn(),
  });

  beforeEach(() => {
    fakeController.playTrack.mockClear();
    fakeController.pause.mockClear();
  });

  it("isPlaying/currentTrack/loadNonce changes never issue engine commands", () => {
    const track = makeTrack();
    const { rerender } = render(<PlayerBar {...props(false, track)} />);

    rerender(<PlayerBar {...props(true, track, 1)} />);
    rerender(<PlayerBar {...props(false, track, 2)} />);
    rerender(<PlayerBar {...props(true, makeTrack({ id: "track-2" }), 3)} />);

    expect(fakeController.playTrack).not.toHaveBeenCalled();
    expect(fakeController.pause).not.toHaveBeenCalled();
  });
});
