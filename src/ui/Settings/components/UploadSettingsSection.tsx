import { useState } from "react";
import { Download, Files, FolderOpen, Gauge, Layers, Move } from "lucide-react";
import { useTranslation } from "react-i18next";

import { UploadChunkDropdown } from "./UploadChunkDropdown";
import { UploadConflictDropdown } from "./UploadConflictDropdown";
import { UploadFabBehaviorDropdown } from "./UploadFabBehaviorDropdown";
import { MediaDownloadCooldownSection } from "./MediaDownloadCooldownSection";
import { SportsRecordingsFolderRow } from "../../components/SportsRecordingsFolderRow";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_CLASS,
  SettingsGroupHeader,
} from "./SettingsGroupHeader";
import { useDownloadPathSetting } from "../useDownloadPathSetting";
import { truncatePathMiddle } from "../../../utils/truncatePath";
import {
  DEFAULT_UPLOAD_STREAMS,
  MAX_UPLOAD_STREAMS,
  MIN_UPLOAD_STREAMS,
  getUploadStreams,
  setUploadStreams,
} from "../../../utils/uploadSettings";

/**
 * The section that owns every transfer setting (P7): where downloads land, how
 * many files upload at once, how big one chunk is, and how duplicate names
 * are handled.
 *
 * The download-location row USED to live in "Preferences". It moved here, not
 * copied: one `useDownloadPathSetting` instance, one row, one dialog. It is the
 * first row of this section because it is the brother of the upload rows — both
 * answer "how does a transfer behave on this machine" — and keeping them apart
 * made the user hunt in two places for one topic.
 *
 * Layout is the settings page's shared row shape (`SETTINGS_ROW_CLASS`) — a
 * 48px tinted tile, a label, and the control on the right, all on the same
 * 12px inset as every other group. No hint line under the streams/chunk rows:
 * the queue lowers the chunk itself when `chunk × streams` would exceed its RAM
 * budget, so the note that used to explain that trade-off described something
 * the user cannot act on here. The conflict row stays label + dropdown only.
 *
 * ## Streams: an editable number, not a stepper-only widget
 *
 * Typing is the fastest way to move between "1" and "8", so the value is a real
 * text input with `inputMode="numeric"`. The contract:
 *
 * - digits only (`/\D/g` is stripped as you type), at most two of them —
 *   `max` is 8, so "12" is still a legal draft and is clamped on commit;
 * - EMPTY is a legal draft state: a field that snaps back to "1" the moment you
 *   select-all and delete is unusable, so nothing is written while you type;
 * - committing happens on blur and on Enter, and always lands inside 1..8:
 *   empty / not a number / 0 -> 1, anything above 8 -> 8;
 * - Escape abandons the draft and shows the stored value again;
 * - the −/+ buttons stay, because "one more file at a time" is the common move.
 *
 * `type="text"` (not `number`) on purpose: the native number input adds spinner
 * arrows, accepts `e`/`+`/`-` and, on some locales, a decimal separator — none
 * of which mean anything here.
 */
const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const ICON_CLASS = "w-6 h-6 text-brand-text";
const LABEL_CLASS = "text-base font-semibold text-gray-900 dark:text-gray-100";
const PATH_CLASS =
  "text-sm text-gray-500 dark:text-gray-400 truncate max-w-[280px] sm:max-w-[400px]";
/** Same 8px radius / tinted fill family as the dropdown trigger next to it. */
const STEP_BUTTON_CLASS =
  "w-8 h-8 flex items-center justify-center text-base font-semibold text-gray-700 dark:text-gray-300 rounded-lg bg-gray-100 dark:bg-[#1f2024] hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-colors disabled:opacity-40 disabled:cursor-not-allowed";
/** The `OptionDropdown` trigger's own geometry (bg / radius / padding / text),
 *  narrowed to a 3-4 character field and centred. */
const INPUT_CLASS =
  "w-16 text-center bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-sm font-medium rounded-xl px-4 py-2.5 outline-none focus:ring-2 focus:ring-brand-primary/40 border border-transparent tabular-nums";

/** Longest draft accepted while typing: 8 is one digit, "12" is two. */
const MAX_DRAFT_DIGITS = 2;

function clampStreams(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UPLOAD_STREAMS;
  return Math.min(
    MAX_UPLOAD_STREAMS,
    Math.max(MIN_UPLOAD_STREAMS, Math.round(value)),
  );
}

/**
 * The value a draft commits to: empty / unparsable / 0 land on the minimum, a
 * number above the ceiling lands on the maximum, everything else is itself.
 * "Empty" is deliberately NOT "keep the previous value": the user who clears the
 * field and leaves it has asked for the smallest queue, and guessing silently is
 * worse than applying the floor.
 */
function commitValue(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (raw === "" || !Number.isFinite(parsed) || parsed <= 0) {
    return MIN_UPLOAD_STREAMS;
  }
  return clampStreams(parsed);
}

export function UploadSettingsSection() {
  const { t } = useTranslation();
  const [streams, setStreamsState] = useState(getUploadStreams);
  /** `null` = not editing, so the field renders the committed value. */
  const [draft, setDraft] = useState<string | null>(null);
  const { downloadPath, isPicking, handlePickDownloadPath } =
    useDownloadPathSetting();

  const commit = (next: number): void => {
    const clamped = clampStreams(next);
    setStreamsState(clamped);
    setDraft(null);
    setUploadStreams(clamped);
  };

  const commitDraft = (): void => {
    commit(commitValue((draft ?? String(streams)).trim()));
  };

  return (
    <div data-testid="upload-settings-section" className={SETTINGS_GROUP_CLASS}>
      <SettingsGroupHeader
        title={t("settings.uploads_section")}
        description={t("settings.uploads_desc")}
      />

      {/* Download location: moved here from "Preferences" (one instance, one
          hook call, same button and keys). */}
      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Download aria-hidden="true" className={ICON_CLASS} />
          </div>
          <div className="min-w-0">
            <p className={LABEL_CLASS}>{t("settings.download_location")}</p>
            <p title={downloadPath} className={PATH_CLASS}>
              {truncatePathMiddle(downloadPath)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => {
              void handlePickDownloadPath();
            }}
            disabled={isPicking}
            className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <FolderOpen className="w-4 h-4" />
            {t("settings.change_path")}
          </button>
        </div>
      </div>

      <SportsRecordingsFolderRow />

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Gauge aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>{t("settings.upload_streams")}</p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="upload-streams-decrease"
            aria-label={`${t("settings.upload_streams")} -`}
            disabled={streams <= MIN_UPLOAD_STREAMS}
            onClick={() => {
              commit(streams - 1);
            }}
            className={STEP_BUTTON_CLASS}
          >
            -
          </button>
          <input
            data-testid="upload-streams-input"
            type="text"
            spellCheck={false}
            inputMode="numeric"
            autoComplete="off"
            maxLength={MAX_DRAFT_DIGITS}
            role="spinbutton"
            aria-label={t("settings.upload_streams")}
            aria-valuemin={MIN_UPLOAD_STREAMS}
            aria-valuemax={MAX_UPLOAD_STREAMS}
            aria-valuenow={streams}
            value={draft ?? String(streams)}
            onChange={(e) => {
              // Digits only, capped: pasting "12abc" must not reach parseInt
              // with a letter in it, and a third digit could only be clamped.
              setDraft(
                e.target.value.replace(/\D/g, "").slice(0, MAX_DRAFT_DIGITS),
              );
            }}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitDraft();
              } else if (e.key === "Escape") {
                setDraft(null);
              }
            }}
            className={INPUT_CLASS}
          />
          <button
            type="button"
            data-testid="upload-streams-increase"
            aria-label={`${t("settings.upload_streams")} +`}
            disabled={streams >= MAX_UPLOAD_STREAMS}
            onClick={() => {
              commit(streams + 1);
            }}
            className={STEP_BUTTON_CLASS}
          >
            +
          </button>
        </div>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Layers aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>{t("settings.upload_chunk_size")}</p>
        </div>

        <div className="shrink-0">
          <UploadChunkDropdown />
        </div>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Files aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>{t("settings.upload_conflict_label")}</p>
        </div>

        <div className="shrink-0">
          <UploadConflictDropdown />
        </div>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Move aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>
            {t("settings.upload_fab_behavior_label")}
          </p>
        </div>

        <div className="shrink-0">
          <UploadFabBehaviorDropdown />
        </div>
      </div>

      {/* Hidden together with the HHPanda/STP gate; the stored preference stays. */}
      <MediaDownloadCooldownSection />
    </div>
  );
}
