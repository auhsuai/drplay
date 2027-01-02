import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSportsRecordingStore } from "../../store/sportsRecordingStore";
import { captureError } from "../../utils/errorLog";
import {
  formatRecordingSize,
  isTauriRuntime,
} from "../../utils/sportsRecording";
import {
  getSportsRecordingSettings,
  setSportsRecordingsDirectory,
} from "../../utils/sportsRecordings";
import { showErrorToast } from "../../utils/simpleToast";
import { truncatePathMiddle } from "../../utils/truncatePath";
import { SETTINGS_ROW_CLASS } from "../Settings/components/SettingsGroupHeader";

const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const ICON_CLASS = "w-6 h-6 text-brand-text";
const LOG_SOURCE = "sportsRecordingsFolderRow";

interface FolderState {
  dir: string;
  freeBytes: number | null;
}

/**
 * Settings row for the sports recordings folder, reusing the download-folder
 * row shape and native folder picker. Skips the command outside Tauri so
 * existing Settings tests without a Tauri bridge stay untouched.
 */
export function SportsRecordingsFolderRow() {
  const { t } = useTranslation();
  const savedRevision = useSportsRecordingStore((state) => state.savedRevision);
  const [state, setState] = useState<FolderState | null>(null);
  const [picking, setPicking] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    void getSportsRecordingSettings()
      .then((settings) => {
        if (cancelled) return;
        setState({
          dir: settings.recordingsDir,
          freeBytes: settings.freeBytes,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `load-failed:${error instanceof Error ? error.name : "unknown"}`,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [savedRevision]);

  const handlePick = async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setPicking(true);
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t("settings.select_sports_recordings_folder"),
      });
      if (typeof selected === "string" && selected.trim() !== "") {
        const settings = await setSportsRecordingsDirectory(selected);
        setState({
          dir: settings.recordingsDir,
          freeBytes: settings.freeBytes,
        });
      }
    } catch (error: unknown) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `change-dir-failed:${error instanceof Error ? error.name : "unknown"}`,
      });
      showErrorToast(t("sports.recordings.change_dir_failed"));
    } finally {
      busyRef.current = false;
      setPicking(false);
    }
  };

  return (
    <div
      data-testid="settings-sports-recordings-row"
      className={SETTINGS_ROW_CLASS}
    >
      <div className="flex items-center gap-4 min-w-0">
        <div className={TILE_CLASS}>
          <FolderOpen aria-hidden="true" className={ICON_CLASS} />
        </div>
        <div className="min-w-0">
          <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
            {t("settings.sports_recordings_folder")}
          </p>
          {state !== null ? (
            <p
              data-testid="settings-sports-recordings-path"
              title={state.dir}
              className="text-sm text-gray-500 dark:text-gray-400 truncate max-w-[280px] sm:max-w-[400px]"
            >
              {truncatePathMiddle(state.dir)}
            </p>
          ) : null}
          {state !== null && state.freeBytes !== null ? (
            <p
              data-testid="settings-sports-recordings-free"
              className="text-xs text-gray-500 dark:text-gray-400"
            >
              {t("sports.recordings.free_space", {
                size: formatRecordingSize(state.freeBytes),
              })}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          data-testid="settings-sports-recordings-change"
          disabled={picking}
          onClick={() => {
            void handlePick();
          }}
          className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <FolderOpen className="w-4 h-4" aria-hidden="true" />
          {t("sports.recordings.change_folder")}
        </button>
      </div>
    </div>
  );
}
