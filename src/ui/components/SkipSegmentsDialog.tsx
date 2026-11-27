import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import i18next from "i18next";
import { Clock, Pencil, Plus, Trash2 } from "lucide-react";
import { db } from "../../db/db";
import { AudioController } from "../../lib/AudioController";
import { onPlayerUi } from "../../player/playerUiBus";
import { usePlayerStore } from "../../store/playerStore";
import { useSkipSegmentsStore } from "../../store/skipSegmentsStore";
import { captureError } from "../../utils/errorLog";
import { showErrorToast, showSuccessToast } from "../../utils/simpleToast";
import { getCurrentUserEmail } from "../../utils/storageKeys";
import {
  sortSegments,
  validateSegmentCandidate,
} from "../../utils/skipSegments/logic";
import type { SegmentValidationReason } from "../../utils/skipSegments/logic";
import {
  listSegmentsForScope,
  saveSegment,
  setSegmentEnabled,
  softDeleteSegment,
} from "../../utils/skipSegments/repository";
import {
  formatTimeInput,
  parseTimeInput,
} from "../../utils/skipSegments/timeInput";
import {
  SKIP_CATEGORIES,
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
} from "../../utils/skipSegments/types";
import type {
  SkipCategory,
  SkipSegment,
  SkipSegmentScope,
} from "../../utils/skipSegments/types";
import { ConfirmDialog } from "./ConfirmDialog";
import { FolderDialogHeader } from "./FolderDialogHeader";
import { OptionDropdown } from "./OptionDropdown";
import { Skeleton } from "./Skeleton";
import {
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "./folderDialogButtonStyles";

/**
 * The segment editor: the ONE surface allowed to create, edit, enable, disable
 * and delete skip segments.
 *
 * It has no props and owns its open state by subscribing to the player-UI bus,
 * exactly like App does for `media-info`: the dialog is mounted once in App and
 * every entry point (the video menu, the PlayerBar ⋮, a Drive row menu) just
 * emits `skip-segments` with the scope it wants edited. That keeps three menu
 * call sites from having to thread a callback through MoreMenu.
 *
 * It never writes to `skipSegmentsStore`. The repository dispatches
 * `SKIP_SEGMENTS_CHANGED_EVENT` after every mutation, so the rail and the
 * player's enforcer re-resolve on their own; this file only re-reads its own
 * scope so the list it shows matches what was stored.
 */

const LOGGER_SOURCE = "SkipSegmentsDialog";

const TITLE_ID = "skip-segments-title";

/** Skeleton row count while the first read is in flight (mirrors a short list). */
const LOADING_ROWS = 3;

/** Default category for a brand-new segment: the most common use of the feature. */
const DEFAULT_CATEGORY: SkipCategory = "intro";

const INPUT_CLASS =
  "w-full bg-gray-100 dark:bg-[#25262a] hover:bg-gray-200/70 dark:hover:bg-[#2c2d32] focus:bg-gray-200 dark:focus:bg-[#2c2d32] text-gray-900 dark:text-white text-sm rounded-xl px-4 py-3 outline-none transition-all duration-300 placeholder:text-gray-400 dark:placeholder:text-gray-500";

/** Icon-only row action; the exact string ConfirmDialog uses for its close X. */
const ICON_BUTTON_CLASS =
  "text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors disabled:opacity-50";

/** Toggle markup copied verbatim from SettingsTab's per-setting switch. */
const TOGGLE_TRACK_CLASS =
  "w-11 h-6 bg-gray-200 dark:bg-[#2A2A2A] peer-focus-visible:ring-2 peer-focus-visible:ring-brand-primary/40 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-brand-primary";

/** The category dot: `SKIP_CATEGORY_STYLE.dot` carries colour only, so size lives here. */
const DOT_CLASS = "w-3 h-3 rounded-full shrink-0";

/**
 * Every rejection the editor can show, mapped to its locale key.
 *
 * The six validation reasons are `SegmentValidationReason` verbatim (kebab-case
 * in logic.ts, underscored in the key), plus the two repository-only failures.
 * The `satisfies` clause keeps this exhaustive at compile time: adding a reason
 * to logic.ts without a key here is a type error, not a silent default toast.
 */
const REASON_MESSAGE_KEY = {
  "non-finite": "skip_segments.error.non_finite",
  "negative-start": "skip_segments.error.negative_start",
  "end-not-after-start": "skip_segments.error.end_not_after_start",
  "too-short": "skip_segments.error.too_short",
  overlap: "skip_segments.error.overlap",
  "beyond-duration": "skip_segments.error.beyond_duration",
  "no-account": "skip_segments.error.no_account",
  persistence: "skip_segments.error.persistence",
} as const satisfies Record<
  SegmentValidationReason | "no-account" | "persistence",
  string
>;

type SaveFailureReason = keyof typeof REASON_MESSAGE_KEY;

function isSaveFailureReason(value: string): value is SaveFailureReason {
  return Object.prototype.hasOwnProperty.call(REASON_MESSAGE_KEY, value);
}

/**
 * Category labels come from `SKIP_CATEGORY_LABEL_KEYS`, whose values are typed
 * as plain `string` (that module must not depend on this build's resources), so
 * the key cannot narrow to i18next's literal union through the hook. The
 * `defaultValue: key` overload is i18next's string-key signature and a missing
 * key then falls back to the key itself instead of becoming a type error — the
 * exact treatment `usePlayerSkipSegments` gives the identical map. The
 * component still re-renders on a language change because it calls
 * `useTranslation()`; only the label lookup takes this path.
 */
function categoryLabel(category: SkipCategory): string {
  const key = SKIP_CATEGORY_LABEL_KEYS[category];
  return i18next.t(key, { defaultValue: key });
}

/** Category options for the picker, in the canonical order, with their dot. */
function categoryOptions(): {
  value: string;
  label: string;
  leading: React.ReactNode;
}[] {
  return SKIP_CATEGORY_ORDER.map((category) => ({
    value: category,
    label: categoryLabel(category),
    leading: (
      <span
        className={`${SKIP_CATEGORY_STYLE[category].dot} ${DOT_CLASS}`}
        aria-hidden="true"
      />
    ),
  }));
}

function isSkipCategory(value: string): value is SkipCategory {
  return (SKIP_CATEGORIES as readonly string[]).includes(value);
}

interface SegmentRowProps {
  segment: SkipSegment;
  categoryLabel: string;
  enabledLabel: string;
  editLabel: string;
  deleteLabel: string;
  disabled: boolean;
  /**
   * Whether the file's own chapter metadata currently outranks this row.
   *
   * The row is NOT disabled or hidden when this is true: it is still stored, still
   * editable and still the user's segment. The badge exists so a band missing
   * from the rail has an explanation on this exact row.
   */
  suppressedByChapter: boolean;
  suppressedLabel: string;
  onToggle: (segment: SkipSegment, next: boolean) => void;
  onEdit: (segment: SkipSegment) => void;
  onDelete: (segment: SkipSegment) => void;
}

/**
 * The suppression badge, reusing the shipped chip language
 * (`SKIP_CATEGORY_STYLE[..].chip` is the same shape) at the small size this row
 * has room for.
 */
const SUPPRESSED_BADGE_CLASS =
  "inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200";

/** One stored segment: colour dot, label, range, on/off switch, edit, delete. */
function SegmentRow({
  segment,
  categoryLabel,
  enabledLabel,
  editLabel,
  deleteLabel,
  disabled,
  suppressedByChapter,
  suppressedLabel,
  onToggle,
  onEdit,
  onDelete,
}: SegmentRowProps): React.JSX.Element {
  return (
    <div
      data-testid="skip-segments-row"
      className="flex items-center justify-between gap-4 py-3"
    >
      <div className="flex items-center gap-4 min-w-0">
        <span
          className={`${SKIP_CATEGORY_STYLE[segment.category].dot} ${DOT_CLASS}`}
          aria-hidden="true"
        />
        <div className="min-w-0">
          <p className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate">
            {segment.label ?? categoryLabel}
          </p>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {formatTimeInput(segment.start)} - {formatTimeInput(segment.end)}
          </p>
        </div>
        {suppressedByChapter && (
          // Not a warning: nothing is wrong and nothing was lost. It explains
          // why this range is not on the rail right now, so the row cannot look
          // like a segment the app is ignoring for no reason.
          <span
            data-testid={`skip-segments-suppressed-${segment.id}`}
            title={suppressedLabel}
            className={`${SUPPRESSED_BADGE_CLASS} shrink-0`}
          >
            {suppressedLabel}
          </span>
        )}
      </div>

      <div className="flex items-center gap-4 shrink-0">
        <label className="relative inline-flex items-center cursor-pointer">
          <span className="sr-only">{enabledLabel}</span>
          <input
            type="checkbox"
            data-testid={`skip-segments-toggle-${segment.id}`}
            checked={segment.enabled}
            disabled={disabled}
            onChange={(e) => {
              onToggle(segment, e.target.checked);
            }}
            className="sr-only peer"
          />
          <div className={TOGGLE_TRACK_CLASS} />
        </label>
        <button
          type="button"
          data-testid={`skip-segments-edit-${segment.id}`}
          aria-label={editLabel}
          title={editLabel}
          disabled={disabled}
          onClick={() => {
            onEdit(segment);
          }}
          className={ICON_BUTTON_CLASS}
        >
          <Pencil className="w-4 h-4" />
        </button>
        <button
          type="button"
          data-testid={`skip-segments-delete-${segment.id}`}
          aria-label={deleteLabel}
          title={deleteLabel}
          disabled={disabled}
          onClick={() => {
            onDelete(segment);
          }}
          className={ICON_BUTTON_CLASS}
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

export function SkipSegmentsDialog(): React.JSX.Element | null {
  const { t } = useTranslation();
  const audio = AudioController.getInstance();

  const [scope, setScope] = useState<SkipSegmentScope | null>(null);
  const [segments, setSegments] = useState<SkipSegment[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [scopeName, setScopeName] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SkipSegment | null>(null);

  // Form state, shared by "add" and "edit": `editingId === null` means add.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingEnabled, setEditingEnabled] = useState(true);
  const [startText, setStartText] = useState("");
  const [endText, setEndText] = useState("");
  const [category, setCategory] = useState<SkipCategory>(DEFAULT_CATEGORY);
  const [labelText, setLabelText] = useState("");

  const startInputRef = useRef<HTMLInputElement>(null);
  // Guards the async reads: a response for a superseded scope (or for a closed
  // session) must never overwrite the list the user is looking at.
  const requestRef = useRef(0);

  // Which rows the FILE'S OWN chapter metadata currently outranks.
  //
  // The store's list describes the track that is LOADING, so it only applies to
  // this editor when the open scope is that same file. A folder scope (or any
  // other file) shows no badges: claiming a suppression we never computed would
  // be worse than showing none.
  const chapterSuppressed = useSkipSegmentsStore(
    (state) => state.chapterSuppressedSegments,
  );
  const playingTrackId = usePlayerStore(
    (state) => state.currentTrack?.id ?? null,
  );
  const suppressedIds =
    scope !== null && scope.kind === "file" && scope.trackId === playingTrackId
      ? new Set(chapterSuppressed.map((entry) => entry.id))
      : new Set<string>();

  const isOpen = scope !== null;

  const resetForm = useCallback(() => {
    setEditingId(null);
    setEditingEnabled(true);
    setStartText("");
    setEndText("");
    setCategory(DEFAULT_CATEGORY);
    setLabelText("");
  }, []);

  /**
   * Read `target`'s rows and publish them, but only if `requestId` is still the
   * current session. The caller owns the id so one open can cover the name read
   * AND the list read: if the id were minted here, a superseded open could
   * re-validate itself mid-flight and paint another scope's rows.
   */
  const applyList = useCallback(
    async (target: SkipSegmentScope, requestId: number) => {
      try {
        // The repository reports failures as an empty list and logs them
        // itself, so there is nothing beyond the defensive catch below.
        const list = await listSegmentsForScope(target);
        if (requestRef.current !== requestId) return;
        setSegments(sortSegments(list));
      } catch (err: unknown) {
        if (requestRef.current !== requestId) return;
        setSegments([]);
        void captureError({
          level: "error",
          source: LOGGER_SOURCE,
          message: `list-failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        if (requestRef.current === requestId) setIsLoading(false);
      }
    },
    [],
  );

  /**
   * Open the editor on `target`: reset the panel, resolve the name the header
   * shows, then load the rows.
   *
   * This runs from the BUS CALLBACK, not from an effect keyed on `scope`. Two
   * reasons: a synchronous `setState` inside an effect cascades renders
   * (react-hooks/set-state-in-effect), and more importantly the reset and the
   * load belong to the SAME open — an effect would let a render in between show
   * the previous scope's rows under the new scope's title.
   */
  const openScope = useCallback(
    async (target: SkipSegmentScope) => {
      requestRef.current += 1;
      const requestId = requestRef.current;
      setSegments([]);
      setIsLoading(true);
      setScopeName(null);
      setDeleteTarget(null);
      resetForm();
      setScope(target);

      // The playing track already carries its title, so the common
      // "file scope for the current track" path costs no Dexie read.
      const current = usePlayerStore.getState().currentTrack;
      if (
        target.kind === "file" &&
        current !== null &&
        current.id === target.trackId
      ) {
        setScopeName(current.title);
      } else {
        const id = target.kind === "file" ? target.trackId : target.folderId;
        try {
          const row = await db.files.get([getCurrentUserEmail(), id]);
          if (requestRef.current === requestId) {
            setScopeName(row?.name ?? id);
          }
        } catch (err: unknown) {
          if (requestRef.current === requestId) {
            // The id is still a correct subtitle, so the editor stays usable
            // when the name cannot be read.
            setScopeName(id);
            void captureError({
              level: "warn",
              source: LOGGER_SOURCE,
              message: `scope-name-failed: ${err instanceof Error ? err.name : typeof err}`,
            });
          }
        }
      }

      await applyList(target, requestId);
    },
    [applyList, resetForm],
  );

  // ONE subscription for the dialog's lifetime; the bus is how every entry
  // point reaches this surface, so there is no prop to plumb. Unsubscribing on
  // unmount is the only cleanup this surface needs.
  useEffect(() => {
    return onPlayerUi((event) => {
      if (event.kind !== "skip-segments") return;
      void openScope(event.payload.scope);
    });
  }, [openScope]);

  // APG dialog-modal: snapshot the invoker and move focus into the dialog (the
  // start field) in ONE effect — a separate snapshot effect would observe the
  // field as the invoker (same trap NewFolderModal documents). Cleanup restores
  // the invoker on close/unmount and skips body/html and detached nodes.
  useEffect(() => {
    if (!isOpen) return;
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    startInputRef.current?.focus();
    return () => {
      if (
        invoker &&
        invoker !== document.body &&
        invoker !== document.documentElement &&
        invoker.isConnected
      ) {
        invoker.focus();
      }
    };
  }, [isOpen]);

  const handleClose = useCallback(() => {
    requestRef.current += 1;
    setScope(null);
    setSegments([]);
    setDeleteTarget(null);
    setScopeName(null);
    setIsLoading(true);
    resetForm();
  }, [resetForm]);

  // Escape closes the editor — EXCEPT while the delete confirmation is open:
  // that dialog owns the key for its layer, and one press must peel one layer.
  // Window CAPTURE + stopPropagation so the press cannot also reach the queue
  // panel/overlay/player shortcuts behind the modal (APG dialog-modal).
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (deleteTarget !== null) return;
      e.stopPropagation();
      if (!isBusy) handleClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isOpen, isBusy, deleteTarget, handleClose]);

  const handleStartEditing = useCallback((segment: SkipSegment) => {
    setEditingId(segment.id);
    setEditingEnabled(segment.enabled);
    setStartText(formatTimeInput(segment.start));
    setEndText(formatTimeInput(segment.end));
    setCategory(segment.category);
    setLabelText(segment.label ?? "");
  }, []);

  const handleToggle = useCallback(
    (segment: SkipSegment, next: boolean) => {
      setIsBusy(true);
      void (async () => {
        const ok = await setSegmentEnabled(segment.id, next);
        setIsBusy(false);
        if (!ok) {
          showErrorToast(t(REASON_MESSAGE_KEY.persistence));
          return;
        }
        // Applied from the confirmed value instead of re-reading: a re-read
        // would also resurrect rows another device wrote mid-edit, and the
        // switch must reflect what was just stored.
        setSegments((previous) =>
          previous.map((candidate) =>
            candidate.id === segment.id
              ? { ...candidate, enabled: next }
              : candidate,
          ),
        );
      })();
    },
    [t],
  );

  /**
   * Re-read the rows of the scope that is already open (after a save or a
   * delete). Mints a fresh session id so an older in-flight read of the same
   * scope cannot overwrite the newer truth.
   */
  const reloadOpenScope = useCallback(
    async (target: SkipSegmentScope) => {
      requestRef.current += 1;
      setIsLoading(true);
      await applyList(target, requestRef.current);
    },
    [applyList],
  );

  const handleDeleteConfirmed = useCallback(() => {
    if (deleteTarget === null) return;
    const target = deleteTarget;
    setIsBusy(true);
    void (async () => {
      const ok = await softDeleteSegment(target.id);
      setIsBusy(false);
      setDeleteTarget(null);
      if (!ok) {
        showErrorToast(t(REASON_MESSAGE_KEY.persistence));
        return;
      }
      if (scope !== null) await reloadOpenScope(scope);
    })();
  }, [deleteTarget, scope, reloadOpenScope, t]);

  const handleSave = useCallback(() => {
    if (scope === null) return;
    const start = parseTimeInput(startText);
    const end = parseTimeInput(endText);
    // Parsing happens WITHOUT the duration on purpose: a value past the end of
    // the track must surface as `beyond-duration` from the shared validator
    // (one rule, one message) instead of collapsing into "invalid time".
    if (start === null || end === null) {
      showErrorToast(t("skip_segments.error.invalid_time"));
      return;
    }

    // A duration of 0 means the metadata has not loaded yet — the rail skips
    // its own duration-dependent work in exactly that case, and validating
    // against a fake bound would reject legitimate ranges.
    const duration = audio.getDuration();
    const competing = segments.filter(
      (segment) => segment.id !== editingId && segment.deleted !== true,
    );
    const validation = validateSegmentCandidate(
      { start, end },
      competing,
      duration > 0 ? duration : undefined,
    );
    if (!validation.ok) {
      // The map is exhaustive over `SegmentValidationReason` (the `satisfies`
      // clause above proves it), so the index is a total lookup.
      showErrorToast(t(REASON_MESSAGE_KEY[validation.reason]));
      return;
    }

    const label = labelText.trim();
    const input = {
      scope,
      start,
      end,
      category,
      label: label === "" ? undefined : label,
      enabled: editingId === null ? true : editingEnabled,
    };
    const targetId = editingId ?? undefined;
    setIsBusy(true);
    void (async () => {
      const result = await saveSegment(input, targetId);
      setIsBusy(false);
      if (!result.ok) {
        // Every rejection names its own key; an unknown one is logged rather
        // than shown as a generic failure, so a widened reason cannot pass
        // silently.
        const reason = result.reason;
        if (isSaveFailureReason(reason)) {
          showErrorToast(t(REASON_MESSAGE_KEY[reason]));
        } else {
          void captureError({
            level: "warn",
            source: LOGGER_SOURCE,
            message: `unmapped-save-reason: ${String(reason)}`,
          });
          showErrorToast(t(REASON_MESSAGE_KEY.persistence));
        }
        // Deliberately keep the form open with the typed values intact: a
        // failed save must be retryable without retyping (same contract as
        // NewFolderModal's failed create).
        return;
      }
      showSuccessToast(t("skip_segments.dialog.saved"));
      resetForm();
      await reloadOpenScope(scope);
    })();
  }, [
    scope,
    startText,
    endText,
    segments,
    editingId,
    category,
    labelText,
    editingEnabled,
    audio,
    t,
    resetForm,
    reloadOpenScope,
  ]);

  const handleUseCurrent = useCallback(
    (field: "start" | "end") => {
      const value = formatTimeInput(audio.getCurrentTime());
      if (field === "start") setStartText(value);
      else setEndText(value);
    },
    [audio],
  );

  if (!isOpen) return null;

  const subtitle =
    scope.kind === "file"
      ? t("skip_segments.dialog.scope_file", {
          name: scopeName ?? scope.trackId,
        })
      : t("skip_segments.dialog.scope_folder", {
          name: scopeName ?? scope.folderId,
        });

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      role="presentation"
      data-testid="skip-segments-backdrop"
      onClick={(e) => {
        // Only close when the backdrop itself (not the panel) is clicked.
        if (e.target === e.currentTarget && !isBusy) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
        data-testid="skip-segments-dialog"
        tabIndex={-1}
        className="bg-white dark:bg-[#121212] w-full max-w-3xl h-[75vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden"
      >
        <FolderDialogHeader
          titleId={TITLE_ID}
          title={t("skip_segments.dialog.title")}
          subtitle={subtitle}
          onCancel={handleClose}
        />

        <div className="flex-1 overflow-y-auto px-6 py-4 flex flex-col gap-5">
          {isLoading ? (
            <div className="space-y-2">
              {Array.from({ length: LOADING_ROWS }).map((_, index) => (
                <Skeleton key={index} className="h-4 w-2/3 rounded" />
              ))}
            </div>
          ) : segments.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t("skip_segments.dialog.empty")}
            </p>
          ) : (
            <div className="flex flex-col">
              {segments.map((segment) => (
                <SegmentRow
                  key={segment.id}
                  segment={segment}
                  categoryLabel={categoryLabel(segment.category)}
                  enabledLabel={t("skip_segments.dialog.enabled")}
                  editLabel={t("skip_segments.dialog.edit")}
                  deleteLabel={t("common.delete")}
                  disabled={isBusy}
                  suppressedByChapter={suppressedIds.has(segment.id)}
                  suppressedLabel={t(
                    "skip_segments.dialog.suppressed_by_chapter",
                  )}
                  onToggle={handleToggle}
                  onEdit={handleStartEditing}
                  onDelete={setDeleteTarget}
                />
              ))}
            </div>
          )}

          <form
            data-testid="skip-segments-form"
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              handleSave();
            }}
          >
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 flex items-center gap-2">
              {editingId === null ? (
                <Plus className="w-4 h-4 text-brand-text" aria-hidden="true" />
              ) : (
                <Pencil
                  className="w-4 h-4 text-brand-text"
                  aria-hidden="true"
                />
              )}
              {editingId === null
                ? t("skip_segments.dialog.add")
                : t("skip_segments.dialog.edit")}
            </h2>

            <div className="flex items-center gap-4">
              <div className="flex-1 min-w-0 flex flex-col gap-2">
                <span className="text-sm text-gray-500 dark:text-gray-400">
                  {t("skip_segments.dialog.start")}
                </span>
                <input
                  ref={startInputRef}
                  type="text"
                  inputMode="numeric"
                  data-testid="skip-segments-start"
                  value={startText}
                  onChange={(e) => {
                    setStartText(e.target.value);
                  }}
                  disabled={isBusy}
                  className={INPUT_CLASS}
                  placeholder="0:00"
                  spellCheck={false}
                />
              </div>
              <div className="flex-1 min-w-0 flex flex-col gap-2">
                <span className="text-sm text-gray-500 dark:text-gray-400">
                  {t("skip_segments.dialog.end")}
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  data-testid="skip-segments-end"
                  value={endText}
                  onChange={(e) => {
                    setEndText(e.target.value);
                  }}
                  disabled={isBusy}
                  className={INPUT_CLASS}
                  placeholder="0:00"
                  spellCheck={false}
                />
              </div>
            </div>

            {/* One column per time field, so each "Use current" sits under ITS
                input. A single flex row of two buttons let them size to their
                own label text, which is wider than the field above. */}
            <div className="flex items-start gap-4">
              <div className="flex-1 min-w-0">
                <button
                  type="button"
                  data-testid="skip-segments-use-current-start"
                  disabled={isBusy}
                  onClick={() => {
                    handleUseCurrent("start");
                  }}
                  className={`${SECONDARY_BUTTON_CLASS} px-0 text-left text-xs`}
                >
                  <Clock className="w-4 h-4 shrink-0" />
                  <span className="truncate">
                    {t("skip_segments.dialog.use_current")} (
                    {formatTimeInput(audio.getCurrentTime())})
                  </span>
                </button>
              </div>
              <div className="flex-1 min-w-0">
                <button
                  type="button"
                  data-testid="skip-segments-use-current-end"
                  disabled={isBusy}
                  onClick={() => {
                    handleUseCurrent("end");
                  }}
                  className={`${SECONDARY_BUTTON_CLASS} px-0 text-left text-xs`}
                >
                  <Clock className="w-4 h-4 shrink-0" />
                  <span className="truncate">
                    {t("skip_segments.dialog.use_current")} (
                    {formatTimeInput(audio.getCurrentTime())})
                  </span>
                </button>
              </div>
            </div>

            <div className="flex items-center gap-4">
              <OptionDropdown
                ariaLabel={t("skip_segments.dialog.category")}
                value={category}
                options={categoryOptions()}
                onChange={(value) => {
                  if (isSkipCategory(value)) setCategory(value);
                }}
              />
              <input
                type="text"
                data-testid="skip-segments-label"
                value={labelText}
                onChange={(e) => {
                  setLabelText(e.target.value);
                }}
                disabled={isBusy}
                aria-label={t("skip_segments.dialog.label")}
                className={`${INPUT_CLASS} flex-1 min-w-0`}
                placeholder={t("skip_segments.dialog.label")}
                spellCheck={false}
              />
            </div>
          </form>
        </div>

        <div className="px-6 py-4 flex items-center justify-between gap-3 shrink-0">
          <button
            type="button"
            onClick={handleClose}
            disabled={isBusy}
            className={SECONDARY_BUTTON_CLASS}
          >
            {t("skip_segments.dialog.cancel")}
          </button>
          <button
            type="button"
            data-testid="skip-segments-save"
            onClick={handleSave}
            disabled={isBusy}
            className={PRIMARY_BUTTON_CLASS}
          >
            {t("skip_segments.dialog.save")}
          </button>
        </div>
      </div>

      {/* Reused AS-IS from ConfirmDialog: destructive styling, Escape capture
          and focus return all belong to that component. */}
      <ConfirmDialog
        isOpen={deleteTarget !== null}
        title={t("skip_segments.dialog.delete_title")}
        body={t("skip_segments.dialog.delete_body")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("skip_segments.dialog.cancel")}
        onClose={() => {
          if (!isBusy) setDeleteTarget(null);
        }}
        onConfirm={handleDeleteConfirmed}
        isOperating={isBusy}
      />
    </div>
  );
}
