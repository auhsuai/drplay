import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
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
import { PLAYER_COMMAND_IDS } from "../../player/commands/ids";
import { matchesBinding } from "../../player/commands/shortcuts/binding";
import { getOverrides } from "../../player/commands/shortcuts/activeOverrides";
import { resolveBindings } from "../../player/commands/shortcuts/override";
import { logPipViewFailure } from "./pipWindowLog";
import { applyPipAspect } from "./pipWindowSizing";

/** Matches FULLSCREEN_CHROME_HIDE_MS (player/useFullscreenChrome):
 *  the two chrome surfaces are the same affordance on two windows, so they
 *  must disappear after the same idle window. A 2.5s hold here read as "PiP
 *  keeps its controls up" while fullscreen had already cleared. */
const CONTROLS_HIDE_MS = 1_000;
/** Below this viewport height the fixed-px overlays would cover most of the
 *  picture, so the PiP chrome switches to a single compact row. */
const COMPACT_HEIGHT_PX = 340;
const MAIN_WINDOW_LABEL = "main";
/** If main never answers a close request (crashed/hung/reloaded), the PiP
 *  window must still be able to close itself after this bounded wait. */
const CLOSE_FALLBACK_MS = 4_000;

interface PipOwnerEvent {
  owner?: PipOwner;
}

/**
 * Does this keydown activate the PiP toggle (the "return" chord inside PiP)?
 *
 * Read from the registry at EVENT time, not from a render value: the keydown
 * listeners below must keep a stable identity (they are re-registered only when
 * `revealControls` changes, and `pip-state` arrives several times a second), so
 * the override snapshot must not become a dependency. `getOverrides` is a
 * plain module function, so reading it inside the callback sees the freshest
 * snapshot without touching React.
 *
 * Resolving the bindings instead of hard-coding Ctrl+P is what makes a rebind
 * reach this window at all. The command is `systemLocked`, so its Ctrl+P
 * default is ALWAYS in the resolved list — a user cannot remove it and lock
 * themselves out of the only keyboard exit from the floating window — and an
 * ADDED chord is carried in that same list, so it works here for free.
 */
function isPipToggleChord(event: KeyboardEvent): boolean {
  const bindings = resolveBindings(
    PLAYER_COMMAND_IDS.PLAYER_PIP_TOGGLE,
    getOverrides(),
  );
  return bindings.some((binding) => matchesBinding(event, binding));
}

/**
 * Whether a manual-mode skip prompt is currently on offer in THIS window.
 *
 * Module-scope on purpose. The capture-phase blocker below is registered inside
 * an effect that depends on `revealControls`; making the prompt a React
 * dependency would re-register that listener on every `pip-state` publish
 * (~4/s), and a key pressed in the gap between teardown and re-registration
 * would reach the app. A plain module boolean is read at EVENT time, so it needs
 * no dependency and can never be stale between renders. The bridge is its only
 * writer (`setPipSkipPromptPresent`) because that is where the payload arrives.
 */
let pipSkipPromptPresent = false;

/** Written by `usePipWindowBridge` on every `pip-state` arrival. */
export function setPipSkipPromptPresent(present: boolean): void {
  pipSkipPromptPresent = present;
}

/**
 * `Enter` with no modifier, i.e. exactly the key the skip prompt advertises
 * (`skip_segments.prompt.key`). Shift+Enter and the modifier variants are NOT
 * this key: they keep the blanket block, so a stray chord cannot trigger a skip.
 */
function isPipSkipEnterKey(event: KeyboardEvent): boolean {
  return (
    event.key === "Enter" &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

/**
 * The capture blocker's second exception, as ONE pure predicate.
 *
 * Exported because the decision is the whole contract of the exception and it is
 * otherwise only reachable through the ordering of two window listeners on the
 * same target (where `preventDefault` is invisible: our own bubble-phase handler
 * cancels the event either way). Testing the predicate pins both halves — the
 * key shape AND the "only while a prompt is on offer" gate — without asserting
 * on that ordering.
 */
export function shouldPassPipSkipEnterKey(event: KeyboardEvent): boolean {
  return pipSkipPromptPresent && isPipSkipEnterKey(event);
}

export interface PipChromeAutoHide {
  /** Attach to the view's root element: the idle countdown refuses to hide the
   *  chrome while keyboard focus is inside it. Owned here so the callbacks
   *  below can stay dependency-free. */
  rootRef: RefObject<HTMLDivElement | null>;
  controlsVisible: boolean;
  compact: boolean;
  revealControls: () => void;
  scheduleHide: () => void;
  cancelHide: () => void;
}

/**
 * Owns everything about the PiP chrome's visibility: the idle countdown, the
 * reveal triggers, the compact-layout flag, and the two document-level blocks
 * that must live as long as the window does.
 *
 * Callback identities are deliberately stable (empty deps): the keydown
 * listeners below are re-registered whenever `revealControls` changes, and
 * `pip-state` arrives several times a second while playing — a dependency on
 * state here would churn listeners at that rate. `rootRef` is a stable ref
 * object owned by this hook, so reading it never needs a dependency.
 */
export function usePipChromeAutoHide(): PipChromeAutoHide {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [compact, setCompact] = useState(
    () => window.innerHeight <= COMPACT_HEIGHT_PX,
  );
  const hideTimerRef = useRef<number | null>(null);

  const scheduleHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
    }
    const run = (): void => {
      hideTimerRef.current = null;
      const active = document.activeElement;
      const focusInside =
        active instanceof HTMLElement &&
        active !== rootRef.current &&
        rootRef.current?.contains(active) === true &&
        active.matches(":focus-visible");
      if (focusInside) {
        hideTimerRef.current = window.setTimeout(run, CONTROLS_HIDE_MS);
        return;
      }
      setControlsVisible(false);
    };
    hideTimerRef.current = window.setTimeout(run, CONTROLS_HIDE_MS);
  }, []);

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  const cancelHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    scheduleHide();
    return () => {
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };
  }, [scheduleHide]);

  useEffect(() => {
    const handleKeyDown = (): void => {
      revealControls();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [revealControls]);

  // The PiP document is a bare video surface: NO shortcut may reach the app
  // from here, not even the app's own transport keys (Space, arrows, M/P/N/F,
  // ...), which are bound on `window` in the main document. A capture-phase
  // listener on `window` is the earliest stop on the propagation path, so
  // every bubble-phase handler — this view's reveal listener above and any
  // future shortcut handler — receives the event already default-prevented and
  // stops acting on it.
  //
  // The PiP toggle is the ONE exception: the toggle listener in the window
  // bridge turns it into the "return" action, so it is deliberately left
  // untouched here. WHICH chord that is comes from the registry, so a rebound
  // toggle keeps its exception and every other chord — including modifier
  // variants of the toggle — is swallowed without an action.
  //
  // `Enter` is the ONE other exception, and only while a prompt is on offer.
  // The PiP window has no prompt of its own: the main window publishes one, and
  // Enter is swallowed here like every other key. It must pass through ONLY
  // while a prompt is actually being offered, otherwise a stray Enter would do
  // nothing (at best) or reach a surface that should stay inert. The flag is
  // read at event time from module scope, so this listener keeps a stable
  // identity and is never re-registered by incoming state.
  useEffect(() => {
    const blockPipShortcuts = (event: KeyboardEvent): void => {
      // Reveal first: blocking a key must not also cost the user the chrome.
      revealControls();
      if (isPipToggleChord(event)) return;
      if (shouldPassPipSkipEnterKey(event)) return;
      // Composing events are blocked too: this document has no text input, so
      // cancelling them cannot break a composition, and letting them through
      // would leave one path by which a shortcut could reach the app.
      event.preventDefault();
    };
    window.addEventListener("keydown", blockPipShortcuts, { capture: true });
    return () => {
      // The options object must match the one above, otherwise the removal
      // silently misses and the block outlives the view.
      window.removeEventListener("keydown", blockPipShortcuts, {
        capture: true,
      });
    };
  }, [revealControls]);

  useEffect(() => {
    const onResize = (): void => {
      setCompact(window.innerHeight <= COMPACT_HEIGHT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, []);

  // The main window blocks the context menu in `useAppGlobalEvents`, but that
  // hook only mounts inside `App` — this document renders `PipWindowView`
  // instead, so WebView2 would otherwise offer reload / save as / inspect /
  // print inside the floating player. Install the same blanket block here,
  // scoped to this document and removed with the view.
  useEffect(() => {
    const blockContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
    };
    document.addEventListener("contextmenu", blockContextMenu);
    return () => {
      document.removeEventListener("contextmenu", blockContextMenu);
    };
  }, []);

  return {
    rootRef,
    controlsVisible,
    compact,
    revealControls,
    scheduleHide,
    cancelHide,
  };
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
 * The published state WITHOUT the playhead, which has its own channel.
 *
 * Typing it out (rather than leaving `currentTime` in and ignoring it) is what
 * makes "read the playhead from state" a compile error instead of a silent
 * stale read.
 */
export type PipViewState = Omit<Partial<PipStatePayload>, "currentTime">;

/**
 * One field's VALUE, reduced to something comparable across an IPC boundary.
 *
 * Scalars compare as themselves. Arrays are described by their contents (see
 * `describeWireValue`), because object identity does NOT survive the wire and
 * is therefore not a fact the receiver can use.
 */
function describeWireValue(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry: unknown) =>
    typeof entry === "object" && entry !== null ? { ...entry } : entry,
  );
}

/**
 * Whether applying `next` to `previous` would produce a DIFFERENT object in any
 * observable way — i.e. whether the publish carries anything new.
 *
 * ## Why CONTENT and not identity
 *
 * The publisher does reuse its flattened arrays between changes
 * (`usePipController`'s chapter cache), and identity comparison would be the
 * cheapest possible test — but it would be WRONG here. `pip-state` crosses the
 * Tauri IPC boundary, which **structured-clones** the payload: the receiver
 * gets brand-new arrays on every single publish, no matter how faithfully main
 * reused its own objects (the publisher says so itself: "identity CANNOT
 * survive structured clone"). A reference-only compare would therefore report
 * "changed" on every publish in the real app, and would only ever bail out in
 * jsdom, where the test hands the view main's own objects directly. That is the
 * worst kind of fix: green in tests, dead in production.
 *
 * The arrays on this wire are tiny and bounded (a handful of skip segments, a
 * chapter list, one or two buffer ranges — all capped in `usePipController`),
 * and this runs ~4/s on a window with no other work, so a value compare is
 * affordable where a per-publish re-render of the whole floating window is not.
 *
 * The merge is `{...previous, ...next}`, so a key ABSENT from `next` is carried
 * over unchanged; only the keys `next` actually carries can differ. Hence the
 * whole test is "every key of `next` already holds the same value".
 */
function publishedStateIsUnchanged(
  previous: PipViewState,
  next: PipViewState,
): boolean {
  for (const key of Object.keys(next) as Array<keyof PipViewState>) {
    const previousValue = describeWireValue(previous[key]);
    const nextValue = describeWireValue(next[key]);
    if (!wireValuesEqual(previousValue, nextValue)) return false;
  }
  return true;
}

/**
 * Equality for the shallowly-described values above: scalars by `Object.is`,
 * arrays element-wise (one entry deep, which is all this wire has — every array
 * member is a flat record of numbers/strings).
 */
function wireValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left: unknown = a[index];
    const right: unknown = b[index];
    if (typeof left === "object" && left !== null) {
      if (!shallowRecordEqual(left, right)) return false;
      continue;
    }
    if (!Object.is(left, right)) return false;
  }
  return true;
}

/** One level deep, for a flat wire record (`{id,start,end,category}` etc.). */
function shallowRecordEqual(left: object, right: unknown): boolean {
  if (typeof right !== "object" || right === null) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (
      !Object.is(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      )
    ) {
      return false;
    }
  }
  return true;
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

export interface PipAspectLockInput {
  hasTrack: boolean;
  isVideo: boolean;
  /** Media identity: stable track id + title + duration + the two gates. */
  aspectKey: string;
}

/**
 * Applies the video's aspect ratio to the window whenever the loaded media
 * changes.
 *
 * The deps are exactly the caller's three derived values (`aspectKey` already
 * folds in the title and duration), and the guard is a hook-local ref pair:
 * a burst of `pip-state` publishes must not interleave two setSize/setMinSize
 * pairs, and a change that lands mid-run is replayed ONCE afterwards instead of
 * being dropped. A failed apply must not leave the guard stuck on, hence the
 * `finally`.
 */
export function usePipAspectLock({
  hasTrack,
  isVideo,
  aspectKey,
}: PipAspectLockInput): void {
  // Guards the aspect apply sequence against overlapping runs. A burst of
  // `pip-state` events (or StrictMode mounting the effect twice) would
  // otherwise interleave two setSize/setMinSize pairs and let the loser win.
  // `pendingRef` is a queue of ONE: a media change that arrives mid-run is
  // replayed once afterwards instead of being dropped.
  const aspectRunningRef = useRef(false);
  const aspectPendingRef = useRef(false);

  useEffect(() => {
    if (!hasTrack || !isVideo) return;
    if (aspectRunningRef.current) {
      // A media switch arrived while a resize sequence was still in flight.
      // Replay it once after the current one settles instead of interleaving
      // two setSize/setMinSize pairs, where the slower write would win.
      aspectPendingRef.current = true;
      return;
    }
    aspectRunningRef.current = true;
    void (async () => {
      try {
        let replay = true;
        while (replay) {
          aspectPendingRef.current = false;
          await applyPipAspect();
          replay = aspectPendingRef.current;
        }
      } finally {
        aspectRunningRef.current = false;
      }
    })();
  }, [aspectKey, hasTrack, isVideo]);
}
