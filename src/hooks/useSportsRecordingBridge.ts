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
import {
  SPORTS_RECORDING_SCHEDULE_EVENT,
  handleSportsScheduleEvent,
  listSportsRecordingSchedules,
  normalizeSportsScheduleEvent,
} from "../utils/sportsSchedule";

const LOG_SOURCE = "sportsRecordingBridge";

function logWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/**
 * App-level bridge between the Rust recording/schedule managers and the global
 * stores/toasts. Mounted once for the whole window so recordings/schedules keep
 * updating (and the pill/toasts stay accurate) on every tab/player surface.
 */
export function useSportsRecordingBridge(): void {
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    void listSportsRecordings().catch((error: unknown) => {
      logWarn(`sports-recording-list-failed:${errorName(error)}`);
    });
    void listSportsRecordingSchedules().catch((error: unknown) => {
      logWarn(`sports-schedule-list-failed:${errorName(error)}`);
    });

    const register = (
      eventName: string,
      failLabel: string,
      onPayload: (payload: unknown) => void,
    ): void => {
      try {
        const pending = listen<unknown>(eventName, (event) => {
          if (disposed) return;
          onPayload(event.payload);
        });
        void Promise.resolve(pending)
          .then((stop) => {
            if (disposed) {
              stop();
            } else {
              unlisteners.push(stop);
            }
          })
          .catch((error: unknown) => {
            logWarn(`${failLabel}:${errorName(error)}`);
          });
      } catch (error: unknown) {
        logWarn(`${failLabel}:${errorName(error)}`);
      }
    };

    register(
      SPORTS_RECORDING_EVENT,
      "sports-recording-listen-failed",
      (payload) => {
        const normalized = normalizeSportsRecordingEvent(payload);
        if (normalized === null) {
          logWarn("sports-recording-event-invalid");
          return;
        }
        handleSportsRecordingEvent(normalized);
      },
    );
    register(
      SPORTS_RECORDING_SCHEDULE_EVENT,
      "sports-schedule-listen-failed",
      (payload) => {
        const normalized = normalizeSportsScheduleEvent(payload);
        if (normalized === null) {
          logWarn("sports-schedule-event-invalid");
          return;
        }
        handleSportsScheduleEvent(normalized);
      },
    );

    return () => {
      disposed = true;
      for (const stop of unlisteners.splice(0)) {
        stop();
      }
    };
  }, []);
}
