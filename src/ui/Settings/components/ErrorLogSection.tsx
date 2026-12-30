import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useLiveQuery } from "dexie-react-hooks";
import {
  captureError,
  clearErrorLogs,
  exportErrorLogsSanitized,
  exportErrorLogsSanitizedForDate,
  groupLogsByDate,
  sanitizeLogEntry,
  type ErrorLogEntry,
} from "../../../utils/errorLog";
import { db } from "../../../db/db";
import { copyToClipboard } from "../../../utils/copyToClipboard";
import { showErrorToast } from "../../../utils/simpleToast";
import { ChevronDown, ChevronRight, ScrollText } from "lucide-react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { SkeletonTransition } from "../../components/SkeletonTransition";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_CLASS,
  SettingsGroupHeader,
} from "./SettingsGroupHeader";

const ERROR_LOG_SECTION_MODULE = "ErrorLogSection";

const LEVEL_BADGE: Record<ErrorLogEntry["level"], string> = {
  error: "bg-red-500/15 text-red-500 dark:text-red-400",
  warn: "bg-yellow-500/15 text-yellow-600 dark:text-yellow-400",
  info: "bg-blue-500/15 text-blue-500 dark:text-blue-400",
};

function formatTs(ts: number): string {
  // Guard against bad input (slice reuses Slice1 shape; defensive parse).
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString();
}

function LogEntryCard({ entry }: { entry: ErrorLogEntry }) {
  const { t } = useTranslation();
  // SECURITY: each entry is its own text node (<div>/<pre>), mapped from the
  // array. Raw messages are NEVER concatenated into a single HTML blob, and
  // dangerouslySetInnerHTML is NEVER used — preventing log forging via
  // injected newlines. This exact card is reused in both the date-group view
  // and the day-detail view.
  return (
    <div
      key={entry.id}
      className="border-b border-gray-200 dark:border-[#2A2A2A] pb-3 last:border-b-0 last:pb-0"
    >
      <div className="flex items-center gap-2 mb-1">
        <span
          className={`text-[11px] font-bold uppercase px-2 py-0.5 rounded-full ${LEVEL_BADGE[entry.level]}`}
        >
          {entry.level}
        </span>
        <span className="text-xs font-semibold text-gray-700 dark:text-gray-300">
          {entry.source}
        </span>
        <span className="text-xs text-gray-400">{formatTs(entry.ts)}</span>
      </div>
      <pre className="whitespace-pre-wrap break-all text-sm text-gray-800 dark:text-gray-200 font-sans m-0 select-text">
        {entry.message}
      </pre>
      {entry.stack ? (
        <details className="mt-1">
          <summary className="text-xs text-gray-400 cursor-pointer select-none">
            {t("settings.error_log_stack")}
          </summary>
          <pre className="whitespace-pre-wrap break-all text-xs text-gray-500 dark:text-gray-400 mt-1 font-mono m-0 select-text">
            {entry.stack}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

export function ErrorLogSection() {
  const { t } = useTranslation();
  // useLiveQuery subscribes to db.errorLogs writes (captureError() adds rows
  // while this section is mounted), so new/cleared logs appear WITHOUT a
  // remount — the one-shot useEffect+getErrorLogs version went stale.
  // Querier never rejects: on failure it reports via captureError and falls
  // back to [] (useLiveQuery itself rethrows querier errors on render).
  const logs = useLiveQuery(
    () =>
      db.errorLogs
        .orderBy("ts")
        .reverse()
        .toArray()
        .catch((err: unknown) => {
          void captureError({
            level: "error",
            source: ERROR_LOG_SECTION_MODULE,
            message: `failed-to-load-logs: ${err instanceof Error ? err.message : String(err)}`,
          });
          return [];
        }),
    [],
  );
  // undefined until the first query resolves → same "Loading..." gate as the
  // old mount-only fetch (later live re-runs keep the last value, no flicker).
  const loading = logs === undefined;
  const logList = useMemo(() => logs ?? [], [logs]);
  // Entries saved before the redaction upgrade can still contain raw source
  // URLs/names in Dexie. Sanitize a derived view (never mutate DB) and memoize
  // it so unrelated UI state changes don't re-run the redactor (rerender-memo).
  const safeLogList = useMemo(() => logList.map(sanitizeLogEntry), [logList]);
  const dateGroups = useMemo(() => groupLogsByDate(safeLogList), [safeLogList]);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const confirmInFlightRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const [hasSelection, setHasSelection] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      setHasSelection(
        text.length > 0 && sel !== null && el.contains(sel.anchorNode),
      );
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, []);

  const handleCopy = async () => {
    if (logList.length === 0 || busy) return;
    setBusy(true);
    try {
      const sel = window.getSelection();
      const selectedText = sel?.toString().trim() ?? "";
      const hasSelection =
        selectedText.length > 0 &&
        sel !== null &&
        containerRef.current !== null &&
        containerRef.current.contains(sel.anchorNode);
      const text = hasSelection
        ? selectedText
        : selectedDate
          ? await exportErrorLogsSanitizedForDate(selectedDate)
          : await exportErrorLogsSanitized();
      const ok = await copyToClipboard(text);
      if (ok) {
        setCopied(true);
        setTimeout(() => {
          setCopied(false);
        }, 2000);
      } else {
        showErrorToast(t("settings.error_log_copy_error"));
      }
    } catch (err) {
      void captureError({
        level: "error",
        source: ERROR_LOG_SECTION_MODULE,
        message: `failed-to-export-copy-logs: ${err instanceof Error ? err.message : String(err)}`,
      });
      showErrorToast(t("settings.error_log_copy_error"));
    } finally {
      setBusy(false);
    }
  };

  const performClear = async () => {
    setBusy(true);
    try {
      await clearErrorLogs();
    } catch (err) {
      void captureError({
        level: "error",
        source: ERROR_LOG_SECTION_MODULE,
        message: `failed-to-clear-logs: ${err instanceof Error ? err.message : String(err)}`,
      });
      showErrorToast(t("settings.error_log_clear_error"));
    } finally {
      setBusy(false);
    }
  };

  // Clearing wipes the whole journal with no undo — ask first (parity with
  // TrashScreen). This is an in-app dialog, not window.confirm: the Tauri
  // dialog plugin replaces window.confirm with an async shim that invokes a
  // command the Rust plugin no longer registers, so it can never resolve.
  const handleClear = () => {
    if (busy) return;
    setConfirmOpen(true);
  };

  const handleConfirmClear = () => {
    if (confirmInFlightRef.current) return;
    confirmInFlightRef.current = true;
    void (async () => {
      try {
        await performClear();
      } finally {
        confirmInFlightRef.current = false;
        setConfirmOpen(false);
      }
    })();
  };

  const handleCancelClear = useCallback(() => {
    if (confirmInFlightRef.current) return;
    setConfirmOpen(false);
  }, []);

  /**
   * Whether a day row is the open one.
   *
   * The list and the day-detail view are two branches of ONE render, so every
   * row visible in the list is collapsed by construction (expanding it IS the
   * detail view). The comparison stays a comparison instead of a literal
   * `false` so a row that is left open — or a future list that keeps rows
   * beside the detail — still reports its real state to assistive tech.
   */
  const isDayExpanded = (dateKey: string): boolean => selectedDate === dateKey;

  const actionButtons = (
    <div className="flex items-center gap-2 shrink-0">
      <button
        onClick={() => {
          void handleCopy();
        }}
        disabled={logList.length === 0 || busy}
        className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 justify-center"
      >
        <ScrollText className="w-4 h-4" />
        {copied
          ? t("settings.error_log_copied")
          : hasSelection
            ? t("settings.error_log_copy_selected")
            : t("settings.error_log_copy")}
      </button>
      <button
        onClick={handleClear}
        disabled={logList.length === 0 || busy}
        className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
      >
        {t("settings.error_log_clear")}
      </button>
    </div>
  );

  return (
    <div ref={containerRef} className={SETTINGS_GROUP_CLASS}>
      <SettingsGroupHeader
        title={t("settings.error_log_title")}
        description={t("settings.error_log_desc")}
      />

      {selectedDate && (
        <div className="flex items-end justify-between px-3">
          <button
            onClick={() => {
              setSelectedDate(null);
            }}
            className="text-sm font-semibold text-gray-800 dark:text-gray-200 hover:text-brand-text transition-colors py-2.5"
          >
            ← {t("settings.error_log_back")}
          </button>
          {actionButtons}
        </div>
      )}

      <div className="max-h-80 overflow-y-auto">
        <SkeletonTransition
          loading={loading}
          data-testid="error-log-transition"
          skeleton={
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t("loading")}
            </p>
          }
        >
          {logList.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t("settings.error_log_empty")}
            </p>
          ) : selectedDate === null ? (
            <div className="flex flex-col gap-3">
              {dateGroups.map((group) => {
                const isOpen = isDayExpanded(group.dateKey);
                return (
                  <button
                    key={group.dateKey}
                    onClick={() => {
                      setSelectedDate(group.dateKey);
                    }}
                    // A day row IS a disclosure, so it says so: the arrow next to
                    // the count is the visual, `aria-expanded` is the fact.
                    aria-expanded={isOpen}
                    // The shared row inset lives in SETTINGS_ROW_CLASS; this card
                    // therefore does NOT repeat `px-3`, so its background sits on
                    // the column edge while its text joins the same 12px axis as
                    // every other Settings row.
                    className={`${SETTINGS_ROW_CLASS} w-full text-left py-2.5 rounded-lg bg-white dark:bg-[#1a1b1e] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-all`}
                  >
                    <span className="text-sm font-medium text-gray-800 dark:text-gray-100">
                      {group.dateKey}
                    </span>
                    <span className="flex items-center gap-2 shrink-0">
                      {/* A day that exists logged at least one error, so the count
                        wears the error level tokens, not the neutral grey pill. */}
                      <span
                        data-testid="error-day-count-badge"
                        className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${LEVEL_BADGE.error}`}
                      >
                        {t("settings.error_log_count", {
                          count: group.entries.length,
                        })}
                      </span>
                      {isOpen ? (
                        <ChevronDown
                          aria-hidden="true"
                          className="w-5 h-5 text-gray-400"
                        />
                      ) : (
                        <ChevronRight
                          aria-hidden="true"
                          className="w-5 h-5 text-gray-400"
                        />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col gap-3 select-text">
              {dateGroups
                .find((g) => g.dateKey === selectedDate)
                ?.entries.map((entry) => (
                  <LogEntryCard key={entry.id} entry={entry} />
                ))}
            </div>
          )}
        </SkeletonTransition>
      </div>

      <ConfirmDialog
        isOpen={confirmOpen}
        title={t("settings.error_log_clear")}
        body={t("settings.confirm_clear_logs")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        onClose={handleCancelClear}
        onConfirm={handleConfirmClear}
        isOperating={busy}
      />
    </div>
  );
}
