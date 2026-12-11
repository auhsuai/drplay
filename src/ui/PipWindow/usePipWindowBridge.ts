import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { setVideoHostOwner } from "../../lib/videoHost";
import {
  notifyPipReady,
  PIP_EVENTS,
  type PipActionName,
  type PipOwner,
  type PipStatePayload,
} from "../../lib/pipWindow";
import { createPipPlayhead, type PipPlayhead } from "./pipPlayhead";
import { VIDEO_HOST_OWNER_CHANGED_EVENT } from "../NowPlaying/components/VideoSurface";
import { logPipViewFailure } from "./pipWindowLog";
import { isPipToggleChord } from "./pipSkipKeys";
import { publishedStateIsUnchanged, type PipViewState } from "./pipWireCompare";

const MAIN_WINDOW_LABEL = "main";
/** If main never answers a close request (crashed/hung/reloaded), the PiP
 *  window must still be able to close itself after this bounded wait. */
const CLOSE_FALLBACK_MS = 4_000;

interface PipOwnerEvent {
  owner?: PipOwner;
}

export interface PipWindowBridge {
  /**
   * Everything a `pip-state` publish carries EXCEPT the playhead.
   *
   * `currentTime` is deliberately absent: it is the only field that moves on
   * every publish (~4/s), and keeping it here allocated a new state object and
   * re-rendered the whole window four times a second for one number. It travels
   * on `playhead` instead. Every other field is compared by VALUE before it is
   * applied, so a publish that changes nothing visible does not re-render
   * either.
   */
  state: PipViewState;
  /**
   * The playhead channel: the published position, delivered without a render.
   *
   * Consumers are the two leaves that actually SHOW the position (the seek
   * bar's fill/buffer/aria and the clock's text), and they write the DOM
   * directly — the same shape the main window's `SeekBar` uses for
   * `timeupdate`.
   */
  playhead: PipPlayhead;
  /** True while THIS window owns the native video surface. */
  ownerActive: boolean;
  /** Bumped by `refreshSurface`: used as the `VideoSurface` key so a rebuild
   *  gets a fresh element instead of mutating the existing one. */
  surfaceGeneration: number;
  /** Emits a `pip-action` to main. The payload key is ALWAYS present (even
   *  `undefined`): the receiving contract destructures it. */
  sendAction: (action: PipActionName, payload?: unknown) => void;
  /** Optimistic local echo for a seek, so the bar does not freeze while the
   *  round-trip is in flight. Publishes on the playhead channel: no render. */
  patchCurrentTime: (time: number) => void;
  /** Optimistic local echo for a volume drag; clearing mute at any level > 0
   *  matches what the engine does on its side. */
  patchVolume: (volume: number) => void;
  toggleMute: () => void;
}

/**
 * Owns the IPC bridge with the main window: the published `pip-state`, the
 * surface-owner handshake, the ready/refresh signals and the close protocol.
 *
 * Self-contained on purpose — it owns its own state instead of taking setters,
 * so the effect below depends only on stable callbacks. That matters: every
 * `pip-state` publish re-renders the view several times a second, and a
 * dependency on that state would tear down and re-register all five listeners
 * (and the close handler) at that rate, which is both a leak and a correctness
 * hazard for the owner handshake.
 *
 * ## Why the publish does not always re-render (the churn fix)
 *
 * Two changes, each pulling its own weight:
 * 1. the playhead is NOT React state (see `PipPlayhead`): it is the one field
 *    that always changes, and the two leaves that display it write the DOM
 *    instead of re-rendering four times a second;
 * 2. what remains is applied only when it actually differs, field by field, so
 *    a publish whose visible content is identical returns the SAME state object
 *    and React bails out of the render entirely.
 *
 * Neither alone is enough. (1) without (2) still re-renders because the merged
 * object is new every publish; (2) without (1) never bails out while playing
 * because `currentTime` really did move.
 */
export function usePipWindowBridge(): PipWindowBridge {
  const [state, setState] = useState<PipViewState>({});
  // The playhead channel is created ONCE per mount and never replaced: the
  // publisher's identity has to outlive every publish, or the leaves would
  // unsubscribe/resubscribe at publish rate. `useState`'s lazy initializer is
  // the idiomatic way to own a stable non-render instance.
  const [playhead] = useState(createPipPlayhead);
  const [ownerActive, setOwnerActive] = useState(false);
  const [surfaceGeneration, setSurfaceGeneration] = useState(0);
  const allowCloseRef = useRef(false);
  const pipActiveRef = useRef(false);
  const closeFallbackTimerRef = useRef<number | null>(null);

  const clearCloseFallback = useCallback(() => {
    if (closeFallbackTimerRef.current !== null) {
      window.clearTimeout(closeFallbackTimerRef.current);
      closeFallbackTimerRef.current = null;
    }
  }, []);

  // Layer one of the PiP keyboard policy: install the native WebView2
  // browser-accelerator switch on THIS window. The main window gets it in
  // Rust `setup`, but the PiP window is created from JS afterwards, so it has
  // to ask for the policy itself — otherwise WebView2 owns Ctrl+P here and
  // opens its print dialog before the keydown listener below can run.
  //
  // Idempotent in Rust (per-label registration) and re-armed after every
  // close/reopen, so a stale slot can never leave a new window unprotected.
  // A failure costs only the accelerator policy (the JS listener still runs),
  // so it is logged and never blocks the view.
  useEffect(() => {
    void invoke("pip_install_keys_cmd").catch((error: unknown) => {
      logPipViewFailure("install-keys-failed", error);
    });
  }, []);

  const sendAction = useCallback((action: PipActionName, payload?: unknown) => {
    void getCurrentWindow()
      .emitTo(MAIN_WINDOW_LABEL, PIP_EVENTS.action, { action, payload })
      .catch((error: unknown) => {
        logPipViewFailure(`action-${action}-failed`, error);
      });
  }, []);

  useEffect(() => {
    const appWindow = getCurrentWindow();
    const unlisteners: UnlistenFn[] = [];
    const lifecycle = { disposed: false };

    // Layer two of the PiP keyboard policy. Layer one is the native WebView2
    // accelerator switch (src-tauri/src/webview_keys.rs): without it Ctrl+P is
    // consumed by the browser as PRINT before the page ever sees it. This
    // listener then finishes the TOGGLE: the same chord pressed in the main
    // window opens PiP (PLAYER_PIP_TOGGLE -> togglePip -> enterPip), so here it
    // must be the symmetric reverse — bring the app forward and reopen Now
    // Playing (the `return` action, which is exactly what `returnFromPip` does).
    // The X button stays the separate "close to background" affordance; keeping
    // them distinct is what makes the toggle a toggle instead of a second close.
    //
    // The chord comes from the registry, so a rebound toggle (or an added
    // slot) returns from PiP too. Ctrl+P is always among the resolved bindings
    // because `PLAYER_PIP_TOGGLE` is `systemLocked` — the user can append a
    // chord but never remove the default, so this window always has a way out.
    const handlePipToggleKey = (event: KeyboardEvent): void => {
      if (!isPipToggleChord(event)) return;
      event.preventDefault();
      sendAction("return");
    };
    window.addEventListener("keydown", handlePipToggleKey);

    const track = async (promise: Promise<UnlistenFn>): Promise<boolean> => {
      const unlisten = await promise;
      if (lifecycle.disposed) {
        unlisten();
        return false;
      }
      unlisteners.push(unlisten);
      return true;
    };

    void (async () => {
      try {
        if (
          !(await track(
            listen<Partial<PipStatePayload>>(PIP_EVENTS.state, (event) => {
              const { currentTime, ...rest } = event.payload;
              // The playhead first: it is the one field that always moved, and
              // it must land even when nothing else changed.
              if (currentTime !== undefined) playhead.publish(currentTime);
              setState((previous) =>
                // Identical visible content → return the SAME object so React
                // bails out of the render. The merge is kept for fields a
                // partial publish omits (an older/partial `pip-state` must keep
                // the values it did not carry, exactly as before). Comparison is
                // by VALUE: identity cannot survive the IPC structured clone.
                publishedStateIsUnchanged(previous, rest)
                  ? previous
                  : { ...previous, ...rest },
              );
            }),
          ))
        ) {
          return;
        }

        if (
          !(await track(
            listen<PipOwnerEvent>(PIP_EVENTS.owner, (event) => {
              const owner = event.payload.owner === "pip" ? "pip" : "main";
              allowCloseRef.current = owner === "main";
              pipActiveRef.current = owner === "pip";
              setVideoHostOwner(owner);
              // The surface dedupes the physical rect, so a retarget back to
              // an unchanged CSS box would otherwise never re-send it. This
              // event resets that dedupe AND re-sends rect + visibility.
              window.dispatchEvent(new Event(VIDEO_HOST_OWNER_CHANGED_EVENT));
              setOwnerActive(owner === "pip");
              if (owner === "main") clearCloseFallback();
              void appWindow
                .emitTo(MAIN_WINDOW_LABEL, PIP_EVENTS.ownerAck, { owner })
                .catch((error: unknown) => {
                  logPipViewFailure("owner-ack-failed", error);
                });
            }),
          ))
        ) {
          return;
        }

        if (
          !(await track(
            listen(PIP_EVENTS.release, () => {
              clearCloseFallback();
              allowCloseRef.current = true;
              pipActiveRef.current = false;
              setVideoHostOwner("main");
              setOwnerActive(false);
              void appWindow
                .emitTo(MAIN_WINDOW_LABEL, PIP_EVENTS.releaseAck)
                .catch((error: unknown) => {
                  logPipViewFailure("release-ack-failed", error);
                });
            }),
          ))
        ) {
          return;
        }

        if (
          !(await track(
            listen(PIP_EVENTS.requestReady, () => {
              notifyPipReady();
            }),
          ))
        ) {
          return;
        }

        if (
          !(await track(
            listen(PIP_EVENTS.refreshSurface, () => {
              setSurfaceGeneration((previous) => previous + 1);
            }),
          ))
        ) {
          return;
        }

        const unlistenClose = await appWindow.onCloseRequested((event) => {
          if (allowCloseRef.current || !pipActiveRef.current) return;
          event.preventDefault();
          void appWindow
            .emitTo(MAIN_WINDOW_LABEL, PIP_EVENTS.closeRequested)
            .catch((error: unknown) => {
              logPipViewFailure("close-request-emit-failed", error);
            });
          if (closeFallbackTimerRef.current !== null) return;
          // Main is the only component that can release the native surface.
          // If it is gone, waiting forever would make this window unclosable;
          // after the bound, force-destroy it (allow-destroy capability).
          closeFallbackTimerRef.current = window.setTimeout(() => {
            closeFallbackTimerRef.current = null;
            allowCloseRef.current = true;
            pipActiveRef.current = false;
            void appWindow.destroy().catch((error: unknown) => {
              logPipViewFailure("close-fallback-destroy-failed", error);
            });
          }, CLOSE_FALLBACK_MS);
        });
        if (lifecycle.disposed) {
          unlistenClose();
          return;
        }
        unlisteners.push(unlistenClose);

        notifyPipReady();
      } catch (error) {
        logPipViewFailure("listeners-failed", error);
      }
    })();

    return () => {
      lifecycle.disposed = true;
      window.removeEventListener("keydown", handlePipToggleKey);
      clearCloseFallback();
      unlisteners.forEach((unlisten) => {
        unlisten();
      });
    };
    // `playhead` is the channel instance, created once per mount and never
    // replaced (see the `useState(createPipPlayhead)` above), so it is a stable
    // dependency — adding it cannot re-register these listeners. It is included
    // rather than suppressed because the `pip-state` handler closes over it.
  }, [clearCloseFallback, sendAction, playhead]);

  const patchCurrentTime = useCallback(
    (time: number) => {
      // The optimistic seek echo. Published on the playhead channel rather than
      // as React state so the bar shows the target immediately without
      // re-rendering the window — the same DOM-direct path a real publish takes.
      playhead.publish(time);
    },
    [playhead],
  );

  const patchVolume = useCallback((volume: number) => {
    setState((previous) => {
      const next: PipViewState = {
        volume,
        isMuted: volume > 0 ? false : previous.isMuted === true,
      };
      return publishedStateIsUnchanged(previous, next)
        ? previous
        : { ...previous, ...next };
    });
  }, []);

  const toggleMute = useCallback(() => {
    // Always a real change (a flip), so no bail-out test is needed here.
    setState((previous) => ({
      ...previous,
      isMuted: previous.isMuted !== true,
    }));
  }, []);

  return {
    state,
    playhead,
    ownerActive,
    surfaceGeneration,
    sendAction,
    patchCurrentTime,
    patchVolume,
    toggleMute,
  };
}
