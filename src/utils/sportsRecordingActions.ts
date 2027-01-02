import i18next from "i18next";
import { captureError } from "./errorLog";
import { showErrorToast, type ToastAction } from "./simpleToast";
import { requestSportsPlayTrack } from "./sportsPlayTrack";
import {
  buildRecordingTrack,
  listSavedSportsRecordings,
  openSportsRecordingsFolder,
} from "./sportsRecordings";

const LOG_SOURCE = "sportsRecordingActions";

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function logWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
}

export function isSportsDiskStopReason(reason: string): boolean {
  return reason === "diskSpaceLow" || reason === "diskFull";
}

export async function playSavedRecordingByPath(path: string): Promise<boolean> {
  const list = await listSavedSportsRecordings();
  const found = list.recordings.find((item) => item.path === path);
  if (found === undefined) return false;
  requestSportsPlayTrack(buildRecordingTrack(found));
  return true;
}

export function buildRecordingStoppedActions(path: string): ToastAction[] {
  const actions: ToastAction[] = [];
  if (path.trim() !== "") {
    actions.push({
      label: i18next.t("sports.recording.watch_now"),
      onClick: () => {
        void playSavedRecordingByPath(path)
          .then((played) => {
            if (!played) {
              showErrorToast(i18next.t("sports.recording.watch_now_failed"));
            }
          })
          .catch((error: unknown) => {
            logWarn(`watch-now-failed:${errorName(error)}`);
            showErrorToast(i18next.t("sports.recording.watch_now_failed"));
          });
      },
    });
  }
  actions.push({
    label: i18next.t("sports.recording.open_folder"),
    onClick: () => {
      void openSportsRecordingsFolder().catch((error: unknown) => {
        logWarn(`open-folder-failed:${errorName(error)}`);
        showErrorToast(i18next.t("sports.recording.open_folder_failed"));
      });
    },
  });
  return actions;
}
