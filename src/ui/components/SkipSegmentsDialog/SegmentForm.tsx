import React from "react";
import type { TFunction } from "i18next";
import { Clock, Pencil, Plus } from "lucide-react";
import type { AudioController } from "../../../lib/AudioController";
import { formatTimeInput } from "../../../utils/skipSegments/timeInput";
import {
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
} from "../../../utils/skipSegments/types";
import type { SkipCategory } from "../../../utils/skipSegments/types";
import { OptionDropdown } from "../OptionDropdown";
import { DOT_CLASS } from "../SegmentRow";
import { SECONDARY_BUTTON_CLASS } from "../folderDialogButtonStyles";
import { INPUT_CLASS } from "./constants";
import { categoryLabel, isSkipCategory } from "./model";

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

interface SegmentFormProps {
  t: TFunction;
  editingId: string | null;
  startText: string;
  setStartText: (value: string) => void;
  endText: string;
  setEndText: (value: string) => void;
  startInputRef: React.RefObject<HTMLInputElement | null>;
  isBusy: boolean;
  audio: AudioController;
  category: SkipCategory;
  setCategory: (value: SkipCategory) => void;
  labelText: string;
  setLabelText: (value: string) => void;
  handleSave: () => void;
  handleUseCurrent: (field: "start" | "end") => void;
}

export function SegmentForm({
  t,
  editingId,
  startText,
  setStartText,
  endText,
  setEndText,
  startInputRef,
  isBusy,
  audio,
  category,
  setCategory,
  labelText,
  setLabelText,
  handleSave,
  handleUseCurrent,
}: SegmentFormProps): React.JSX.Element {
  return (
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
  );
}
