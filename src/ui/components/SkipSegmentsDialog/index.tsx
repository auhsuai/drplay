import React from "react";
import { useTranslation } from "react-i18next";
import { Clock, Pencil, Plus } from "lucide-react";
import { formatTimeInput } from "../../../utils/skipSegments/timeInput";
import {
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
} from "../../../utils/skipSegments/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { FolderDialogHeader } from "../FolderDialogHeader";
import { OptionDropdown } from "../OptionDropdown";
import { DOT_CLASS, SegmentRow } from "../SegmentRow";
import { Skeleton } from "../Skeleton";
import { SkeletonTransition } from "../SkeletonTransition";
import {
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "../folderDialogButtonStyles";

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

import { INPUT_CLASS, LOADING_ROWS, TITLE_ID } from "./constants";
import { categoryLabel, isSkipCategory } from "./model";
import { useSkipSegmentsDialog } from "./useSkipSegmentsDialog";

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

export function SkipSegmentsDialog(): React.JSX.Element | null {
  const { t } = useTranslation();
  const {
    audio,
    scope,
    segments,
    isLoading,
    scopeName,
    isBusy,
    deleteTarget,
    setDeleteTarget,
    editingId,
    startText,
    setStartText,
    endText,
    setEndText,
    category,
    setCategory,
    labelText,
    setLabelText,
    startInputRef,
    suppressedIds,
    handleClose,
    handleStartEditing,
    handleToggle,
    handleDeleteConfirmed,
    handleSave,
    handleUseCurrent,
  } = useSkipSegmentsDialog(t);

  if (scope === null) return null;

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
          <SkeletonTransition
            loading={isLoading}
            data-testid="skip-segments-dialog-transition"
            skeleton={
              <div className="space-y-2" aria-hidden="true">
                {Array.from({ length: LOADING_ROWS }).map((_, index) => (
                  <Skeleton key={index} className="h-4 w-2/3 rounded" />
                ))}
              </div>
            }
          >
            {segments.length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">
                {t("skip_segments.dialog.empty")}
              </p>
            ) : (
              <div className="flex flex-col editor-stagger-rows">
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
          </SkeletonTransition>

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
