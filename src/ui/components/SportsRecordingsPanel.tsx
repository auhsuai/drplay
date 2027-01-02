import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  CircleAlert,
  FilePlay,
  FolderOpen,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { SportsLanguageBadge } from "./SportsLanguageBadge";
import {
  SportsContextMenu,
  type SportsContextMenuItem,
} from "./SportsContextMenu";
import { useTranslation } from "react-i18next";
import { useSportsRecordingStore } from "../../store/sportsRecordingStore";
import type { Track } from "../../types";
import { captureError } from "../../utils/errorLog";
import {
  formatRecordingElapsed,
  formatRecordingSize,
} from "../../utils/sportsRecording";
import {
  buildRecordingTrack,
  deleteSavedSportsRecording,
  listSavedSportsRecordings,
  setSportsRecordingsDirectory,
  type SportsSavedRecording,
  type SportsSavedRecordingsList,
} from "../../utils/sportsRecordings";
import { showErrorToast } from "../../utils/simpleToast";
import { ConfirmDialog } from "./ConfirmDialog";

const LOG_SOURCE = "sportsRecordingsPanel";

/**
 * Minimal saved-recordings panel for the Sports root (R3). Lists completed
 * `.ts` and crash-left `.ts.part` files from the configured folder, plays one
 * through the normal player/Recent path, deletes after confirmation, and lets
 * the user pick another recordings folder. Full Sports UX styling/tabs land in
 * the later UI/UX slice.
 */
export function SportsRecordingsPanel({
  onPlay,
}: {
  onPlay: (track: Track) => void;
}) {
  const { t } = useTranslation();
  const savedRevision = useSportsRecordingStore((state) => state.savedRevision);
  const [list, setList] = useState<SportsSavedRecordingsList | null>(null);
  const [error, setError] = useState(false);
  const [picking, setPicking] = useState(false);
  const [deleting, setDeleting] = useState<SportsSavedRecording | null>(null);
  const [operating, setOperating] = useState(false);
  const pickBusyRef = useRef(false);
  const [rowMenu, setRowMenu] = useState<{
    position: { x: number; y: number };
    item: SportsSavedRecording;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listSavedSportsRecordings()
      .then((result) => {
        if (cancelled) return;
        setList(result);
        setError(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(true);
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `load-failed:${err instanceof Error ? err.name : "unknown"}`,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [savedRevision]);

  const handlePickFolder = async (): Promise<void> => {
    if (pickBusyRef.current) return;
    pickBusyRef.current = true;
    setPicking(true);
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t("sports.recordings.select_folder"),
      });
      if (typeof selected === "string" && selected.trim() !== "") {
        await setSportsRecordingsDirectory(selected);
      }
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `change-dir-failed:${err instanceof Error ? err.name : "unknown"}`,
      });
      showErrorToast(t("sports.recordings.change_dir_failed"));
    } finally {
      pickBusyRef.current = false;
      setPicking(false);
    }
  };

  const handleDeleteConfirm = (): void => {
    if (deleting === null || operating) return;
    setOperating(true);
    void deleteSavedSportsRecording(deleting.path)
      .then(() => {
        setDeleting(null);
      })
      .catch((err: unknown) => {
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `delete-failed:${err instanceof Error ? err.name : "unknown"}`,
        });
        showErrorToast(t("sports.recordings.delete_failed"));
      })
      .finally(() => {
        setOperating(false);
      });
  };

  const rowMenuItems: SportsContextMenuItem[] =
    rowMenu === null
      ? []
      : [
          {
            id: "play",
            label: t("sports.recordings.play"),
            icon: FilePlay,
            onClick: () => {
              onPlay(buildRecordingTrack(rowMenu.item));
            },
          },
          {
            id: "delete",
            label: t("sports.recordings.delete"),
            icon: Trash2,
            danger: true,
            onClick: () => {
              setDeleting(rowMenu.item);
            },
          },
        ];

  return (
    <section
      data-testid="sports-recordings-panel"
      className="mb-3 rounded-xl bg-[#F8F9FA] dark:bg-[#202124] p-3 flex flex-col gap-2"
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-[15px] font-semibold text-gray-800 dark:text-gray-200">
          {t("sports.recordings.title")}
        </h3>
        <div className="flex items-center gap-2 flex-wrap text-xs text-gray-500 dark:text-gray-400">
          {list !== null ? (
            <>
              <span data-testid="sports-recordings-total">
                {t("sports.recordings.total_size", {
                  size: formatRecordingSize(list.totalSizeBytes),
                })}
              </span>
              {list.freeBytes !== null ? (
                <span data-testid="sports-recordings-free">
                  {t("sports.recordings.free_space", {
                    size: formatRecordingSize(list.freeBytes),
                  })}
                </span>
              ) : null}
              <span
                data-testid="sports-recordings-dir"
                title={list.directory}
                className="truncate max-w-[220px]"
              >
                {list.directory}
              </span>
            </>
          ) : null}
          <button
            type="button"
            data-testid="sports-recordings-refresh"
            aria-label={t("sports.recordings.refresh")}
            title={t("sports.recordings.refresh")}
            onClick={() => {
              useSportsRecordingStore.getState().bumpSavedRevision();
            }}
            className="inline-flex items-center justify-center p-1.5 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden />
          </button>
          <button
            type="button"
            data-testid="sports-recordings-change-dir"
            disabled={picking}
            onClick={() => {
              void handlePickFolder();
            }}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#33343a] disabled:opacity-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
          >
            <FolderOpen className="w-3.5 h-3.5" aria-hidden />
            {t("sports.recordings.change_folder")}
          </button>
        </div>
      </div>

      {error ? (
        <p
          data-testid="sports-recordings-error"
          role="status"
          className="flex items-center gap-2 text-sm text-red-500"
        >
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("sports.recordings.load_failed")}
        </p>
      ) : null}

      {list !== null && list.recordings.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">
          {t("sports.recordings.empty")}
        </p>
      ) : null}

      {list !== null && list.recordings.length > 0 ? (
        <ul className="flex flex-col gap-1 list-none p-0 m-0">
          {list.recordings.map((item) => (
            <li
              key={item.path}
              data-testid="sports-recording-row"
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setRowMenu({
                  position: { x: event.clientX, y: event.clientY },
                  item,
                });
              }}
              className="flex items-center gap-1.5 rounded-lg bg-white dark:bg-[#2a2b2f] px-2 py-1.5"
            >
              <button
                type="button"
                data-testid="sports-recording-play"
                aria-label={t("sports.recordings.play")}
                onClick={() => {
                  onPlay(buildRecordingTrack(item));
                }}
                className="flex-1 min-w-0 flex items-center gap-2 text-left rounded-md p-1 hover:bg-gray-50 dark:hover:bg-[#33343a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
              >
                <FilePlay
                  className="w-4 h-4 shrink-0 text-brand-text"
                  aria-hidden
                />
                <span className="min-w-0 flex-1 flex flex-col">
                  <span
                    data-testid="sports-recording-name"
                    title={item.displayName}
                    className="truncate text-sm font-medium text-gray-800 dark:text-gray-200"
                  >
                    {item.displayName}
                  </span>
                  <span className="flex items-center gap-1.5 min-w-0 text-xs text-gray-500 dark:text-gray-400">
                    {item.scoreHome !== null && item.scoreAway !== null ? (
                      <span
                        data-testid="sports-recording-score"
                        className="shrink-0 rounded bg-brand-primary/10 px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums text-brand-text"
                      >
                        {item.scoreHome} - {item.scoreAway}
                      </span>
                    ) : null}
                    <span className="truncate">
                      {[
                        item.sourceName,
                        formatRecordingElapsed(item.durationMs),
                        formatRecordingSize(item.sizeBytes),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </span>
                <SportsLanguageBadge
                  language={item.language}
                  testId="sports-recording-language"
                />
                {item.incomplete ? (
                  <span
                    data-testid="sports-recording-incomplete"
                    className="shrink-0 rounded bg-amber-100 dark:bg-amber-950/40 px-1.5 py-0.5 text-[11px] font-semibold text-amber-600 dark:text-amber-400"
                  >
                    {t("sports.recordings.incomplete")}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                data-testid="sports-recording-delete"
                aria-label={t("sports.recordings.delete")}
                title={t("sports.recordings.delete")}
                onClick={() => {
                  setDeleting(item);
                }}
                className="shrink-0 inline-flex items-center justify-center p-1.5 rounded-full text-gray-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-500 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
              >
                <Trash2 className="w-4 h-4" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <SportsContextMenu
        position={rowMenu?.position ?? null}
        items={rowMenuItems}
        onClose={() => {
          setRowMenu(null);
        }}
      />
      <ConfirmDialog
        isOpen={deleting !== null}
        title={t("sports.recordings.delete_title")}
        body={t("sports.recordings.delete_confirm", {
          name: deleting?.displayName ?? "",
        })}
        confirmLabel={t("sports.recordings.delete")}
        cancelLabel={t("sports.recordings.cancel")}
        onClose={() => {
          if (!operating) setDeleting(null);
        }}
        onConfirm={handleDeleteConfirm}
        isOperating={operating}
        confirmVariant="destructive"
      />
    </section>
  );
}
