import { useEffect } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { captureError } from "../utils/errorLog";
import {
  SPORTS_RECORDING_EVENT,
  handleSportsRecordingEvent,
  isTauriRuntime,
  listSportsRecordings,
  normalizeSportsRecordingEvent,
} from "../utils/sportsRecording";

const LOG_SOURCE = "sportsRecordingBridge";

function logWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
}

/**
 * App-level bridge between the Rust recording manager and the global
 * recording store/toasts. Mounted once for the whole window so recordings keep
 * updating (and the pill/toasts stay accurate) on every tab/player surface.
 */
export function useSportsRecordingBridge(): void {
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: UnlistenFn | undefined;

    void listSportsRecordings().catch((error: unknown) => {
      logWarn(
        `sports-recording-list-failed:${error instanceof Error ? error.name : "unknown"}`,
      );
    });

    try {
      const pending = listen<unknown>(SPORTS_RECORDING_EVENT, (event) => {
        if (disposed) return;
        const normalized = normalizeSportsRecordingEvent(event.payload);
        if (normalized === null) {
          logWarn("sports-recording-event-invalid");
          return;
        }
        handleSportsRecordingEvent(normalized);
      });
      void Promise.resolve(pending)
        .then((stop) => {
          if (disposed) {
            stop();
          } else {
            unlisten = stop;
          }
        })
        .catch((error: unknown) => {
          logWarn(
            `sports-recording-listen-failed:${error instanceof Error ? error.name : "unknown"}`,
          );
        });
    } catch (error: unknown) {
      logWarn(
        `sports-recording-listen-failed:${error instanceof Error ? error.name : "unknown"}`,
      );
    }

    return () => {
      disposed = true;
      if (unlisten !== undefined) {
        unlisten();
        unlisten = undefined;
      }
    };
  }, []);
}
