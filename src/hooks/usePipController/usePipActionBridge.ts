import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { AudioController } from "../../lib/AudioController";
import { PIP_EVENTS, type PipActionEvent } from "../../lib/pipWindow";
import { emitPlayerUi } from "../../player/playerUiBus";
import { dismissPrompt, skipPromptNow } from "../player/usePlayerSkipSegments";
import { retryCurrentTrack } from "../../utils/playerError";
import { logPipError, safePlaybackTime } from "../pipStateReaders";
import type { PipControllerDeps } from "./types";
import { usePlayerStore } from "../../store/playerStore";
import { isSportsTrack } from "../../utils/sportsRoot";
import { requestSportsChangeSource } from "../../utils/sportsPlayback";

interface UsePipActionBridgeParams {
  isPipActiveRef: { current: boolean };
  depsRef: { current: PipControllerDeps };
  publishPipStateRef: { current: () => void };
  returnFromPip: () => Promise<void>;
  closePipToBackground: () => Promise<void>;
}

export function usePipActionBridge({
  isPipActiveRef,
  depsRef,
  publishPipStateRef,
  returnFromPip,
  closePipToBackground,
}: UsePipActionBridgeParams): void {
  const returnFromPipRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    returnFromPipRef.current = () => returnFromPip();
  }, [returnFromPip]);

  // Same ref-delegate pattern as returnFromPipRef: the action listener is
  // registered once (empty deps), so it must not close over a stale callback.
  const closePipToBackgroundRef = useRef<() => void>(() => {});
  useEffect(() => {
    closePipToBackgroundRef.current = () => {
      void closePipToBackground();
    };
  }, [closePipToBackground]);

  useEffect(() => {
    const unsubs: Array<() => void> = [];
    let disposed = false;

    const track = (promise: Promise<() => void>, label: string): void => {
      void promise
        .then((unlisten) => {
          if (disposed) {
            unlisten();
            return;
          }
          unsubs.push(unlisten);
        })
        .catch((error: unknown) => {
          logPipError(`${label}-listen-failed`, error, "warn");
        });
    };

    track(
      listen<unknown>(PIP_EVENTS.action, (event) => {
        const raw: unknown = event.payload;
        if (typeof raw !== "object" || raw === null) {
          logPipError("pip-action-invalid", "empty payload", "warn");
          return;
        }
        const { action, payload } = raw as PipActionEvent;
        if (action === undefined) {
          logPipError("pip-action-invalid", "missing action", "warn");
          return;
        }
        // A stale PiP window (failed teardown, post-reload page, or after main
        // already returned) must not drive playback. Return is gated too; its
        // own handler is a no-op when PiP is not active.
        if (!isPipActiveRef.current) {
          logPipError("pip-action-ignored", action, "warn");
          return;
        }
        const audio = AudioController.getInstance();

        switch (action) {
          case "togglePlay":
            depsRef.current.onTogglePlay();
            break;
          case "prev":
            depsRef.current.onPrevTrack();
            break;
          case "next":
            depsRef.current.onNextTrack();
            break;
          case "seek": {
            const seekPayload = payload;
            if (
              typeof seekPayload !== "number" ||
              !Number.isFinite(seekPayload)
            ) {
              logPipError("pip-action-invalid", "invalid seek payload", "warn");
              break;
            }
            const duration = safePlaybackTime(audio.getDuration());
            const target =
              duration > 0
                ? Math.min(Math.max(0, seekPayload), duration)
                : Math.max(0, seekPayload);
            audio.seek(target);
            break;
          }
          case "setVolume": {
            const volumePayload = payload;
            if (
              typeof volumePayload !== "number" ||
              !Number.isFinite(volumePayload)
            ) {
              logPipError(
                "pip-action-invalid",
                "invalid setVolume payload",
                "warn",
              );
              break;
            }
            const volume = Math.min(1, Math.max(0, volumePayload));
            if (volume > 0 && audio.isMuted()) {
              audio.toggleMute();
            }
            audio.setVolume(volume);
            // The PiP slider is a second view of the SAME engine value, so the
            // PlayerBar / NowPlaying sliders must follow it. Keyboard chords
            // already announce through this bus; the PiP path is an external
            // writer and has to announce too, or the two views drift apart.
            //
            // Re-read from the engine instead of reusing the payload: the
            // auto-unmute branch above may have flipped `isMuted`, so the bus
            // must carry the state that actually landed.
            emitPlayerUi("volume-changed", {
              volume: audio.getVolume(),
              muted: audio.isMuted(),
            });
            break;
          }
          case "toggleMute":
            audio.toggleMute();
            // The PiP slider is a second view of the SAME engine value, so the
            // PlayerBar / NowPlaying sliders must follow it. Keyboard chords
            // already announce through this bus; the PiP path is an external
            // writer and has to announce too, or the two views drift apart.
            //
            // Muting flips one engine flag and preserves the other (the level
            // is kept for unmute), so the announcement describes the state the
            // engine now holds rather than a pair this call site reconstructs.
            emitPlayerUi("volume-changed", {
              volume: audio.getVolume(),
              muted: audio.isMuted(),
            });
            break;
          case "retry":
            // Same retry the PlayerBar / NowPlaying error button runs (storm
            // guard reset + replay of the store's current track), so the PiP
            // error surface cannot drift from the fullscreen one. It reads the
            // store directly — no ref delegate needed.
            retryCurrentTrack();
            break;
          case "return":
            void returnFromPipRef.current();
            break;
          case "changeSource": {
            const current = usePlayerStore.getState().currentTrack;
            const matchId =
              current !== null && isSportsTrack(current)
                ? current.sports?.matchId
                : undefined;
            void returnFromPipRef.current().then(() => {
              if (!isPipActiveRef.current) {
                depsRef.current.setIsNowPlayingOpen(false);
                depsRef.current.setIsPlayerFullscreen(false);
                requestSportsChangeSource(matchId);
              }
            });
            break;
          }
          case "closePip":
            closePipToBackgroundRef.current();
            break;
          case "skipSegment":
            // The ONLY writer of skip state (engine seek + prompt bookkeeping
            // lives there), so the PiP window cannot drift from the fullscreen
            // pill. Already inside the isPipActiveRef gate above.
            skipPromptNow();
            break;
          case "dismissSkip":
            dismissPrompt();
            break;
          default:
            logPipError("pip-action-unknown", action, "warn");
            break;
        }

        if (action !== "seek" && action !== "return" && action !== "closePip") {
          window.setTimeout(() => {
            publishPipStateRef.current();
          }, 0);
        }
      }),
      "pip-action",
    );

    track(
      listen(PIP_EVENTS.closeRequested, () => {
        if (!isPipActiveRef.current) return;
        // A native close request (Alt+F4; the window is undecorated so there
        // is no title-bar X) is the same intent as the in-window X: dismiss
        // the floating window, keep everything else untouched.
        closePipToBackgroundRef.current();
      }),
      "pip-close-requested",
    );

    track(
      listen(PIP_EVENTS.ready, () => {
        publishPipStateRef.current();
      }),
      "pip-ready",
    );

    return () => {
      disposed = true;
      unsubs.forEach((unlisten) => {
        unlisten();
      });
    };
  }, [isPipActiveRef, depsRef, publishPipStateRef]);
}
