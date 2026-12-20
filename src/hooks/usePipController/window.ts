import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPipWindowOpen } from "../../lib/pipWindow";
import { logPipError } from "../pipStateReaders";

/** Liveness check for the PiP window while it is supposed to be active. */
const PIP_WINDOW_POLL_MS = 1_000;

// The main window can be minimized/hidden (tray) while PiP owns the video.
// Returning must restore it BEFORE the PiP surface is destroyed, or the
// retarget lands in a window nobody can see. Each step is independent:
// show() on a minimized window is a no-op, so unminimize() is required too.
export async function restoreMainWindowForPip(): Promise<void> {
  try {
    const mainWindow = getCurrentWindow();
    try {
      await mainWindow.show();
    } catch (error) {
      logPipError("return-main-show-failed", error, "warn");
    }
    try {
      await mainWindow.unminimize();
    } catch (error) {
      logPipError("return-main-unminimize-failed", error, "warn");
    }
    try {
      await mainWindow.setFocus();
    } catch (error) {
      logPipError("return-main-focus-failed", error, "warn");
    }
  } catch (error) {
    logPipError("return-main-window-failed", error, "warn");
  }
}

interface UsePipWindowLivenessPollParams {
  isPipActive: boolean;
  isPipActiveRef: { current: boolean };
  recoverFromExternalPipClose: () => Promise<void>;
}

export function usePipWindowLivenessPoll({
  isPipActive,
  isPipActiveRef,
  recoverFromExternalPipClose,
}: UsePipWindowLivenessPollParams): void {
  // External destroy/crash: nothing in the PiP document can notify main, so
  // the owner polls for the window's existence and recovers the UI rather
  // than leaving isPipActive (and the hidden Now Playing overlay) latched.
  useEffect(() => {
    if (!isPipActive) return;
    let disposed = false;
    let checking = false;
    const timer = window.setInterval(() => {
      if (disposed || checking) return;
      checking = true;
      void isPipWindowOpen()
        .then((open) => {
          if (disposed || open || !isPipActiveRef.current) return;
          void recoverFromExternalPipClose();
        })
        .catch((error: unknown) => {
          logPipError("pip-window-poll-failed", error, "warn");
        })
        .finally(() => {
          checking = false;
        });
    }, PIP_WINDOW_POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [isPipActive, isPipActiveRef, recoverFromExternalPipClose]);
}
