import type { TFunction } from "i18next";
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleMinus,
  Folder,
} from "lucide-react";
import { useId, useState } from "react";

import { UploadJobRow } from "./UploadJobRow";
import {
  hasLiveJobs,
  totalProgress,
  type UploadFolderGroup as UploadFolderGroupData,
} from "./uploadPanelModel";

/**
 * One folder pick in the upload panel (P12c2): a header that stands in for the
 * fifty rows behind it.
 *
 * The user's words were "show the folder name and how many files are in it, and
 * open it on click", so the default is FOLDED — a finished folder is one line,
 * not fifty. The one exception is a failure: the P10 rule ("a failure is never
 * hidden", because its row owns the only retry button) outranks the folding
 * rule, so a group that contains a failed job opens itself.
 *
 * The open flag is local to this component. The panel renders `null` while
 * closed, so the body (and every group in it) unmounts on close: every reopening
 * starts folded again with no effect resetting anything, and an expansion cannot
 * leak into the next session.
 */
interface UploadFolderGroupProps {
  group: UploadFolderGroupData;
  t: TFunction;
}

export function UploadFolderGroup({ group, t }: UploadFolderGroupProps) {
  const listId = useId();
  // `null` = the user has not decided yet, so the default still applies. Keeping
  // "no choice" separate from "chose closed" is what lets a failure that appears
  // mid-flight open the group without a second render pass, while an explicit
  // collapse stays collapsed.
  const [chosenOpen, setChosenOpen] = useState<boolean | null>(null);
  const open = chosenOpen ?? group.hasFailure;
  const progress = hasLiveJobs(group.jobs) ? totalProgress(group.jobs) : null;

  return (
    <li>
      <button
        type="button"
        data-testid={`upload-group-${group.batchId}`}
        aria-expanded={open}
        // Points at the wrapper, which exists in both states: an id that only
        // appears when expanded is a promise the collapsed state breaks.
        aria-controls={listId}
        // The visible content already reads "Album · 12/50 files · 2 failed",
        // so the name states the ACTION (and its state) instead of repeating it.
        aria-label={
          open
            ? t("upload.group_collapse", { name: group.folderName })
            : t("upload.group_expand", { name: group.folderName })
        }
        onClick={() => {
          setChosenOpen(!open);
        }}
        className="w-full flex items-center gap-2 px-3 py-2 text-left rounded-xl hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors"
      >
        {open ? (
          <ChevronDown
            aria-hidden="true"
            className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-400"
          />
        ) : (
          <ChevronRight
            aria-hidden="true"
            className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-400"
          />
        )}
        <Folder
          aria-hidden="true"
          className="w-4 h-4 shrink-0 text-brand-primary"
        />
        <span
          className="flex-1 min-w-0 truncate text-sm font-medium text-gray-900 dark:text-white"
          title={group.folderName}
        >
          {group.folderName}
        </span>
        {/* The failure count is words + glyph, never colour alone: red text is
            invisible to a colour-blind user and to a screen reader. */}
        {group.failed > 0 && (
          <span
            data-testid={`upload-group-${group.batchId}-failed`}
            className="shrink-0 flex items-center gap-1 text-xs text-red-600 dark:text-red-400 whitespace-nowrap"
          >
            <CircleAlert aria-hidden="true" className="w-3.5 h-3.5" />
            {t("upload.group_failed", { count: group.failed })}
          </span>
        )}
        {group.skipped > 0 && (
          <span
            data-testid={`upload-group-${group.batchId}-skipped`}
            className="shrink-0 flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap"
          >
            <CircleMinus aria-hidden="true" className="w-3.5 h-3.5" />
            {t("upload.group_skipped", { count: group.skipped })}
          </span>
        )}
        <span
          data-testid={`upload-group-${group.batchId}-count`}
          className="shrink-0 text-xs text-gray-500 dark:text-gray-400 tabular-nums whitespace-nowrap"
        >
          {t("upload.group_summary", { done: group.done, total: group.total })}
        </span>
      </button>

      {/* The same byte-weighted rail as the panel's own bar, scoped to this
          folder — and only while this folder can still move. */}
      {progress !== null && (
        <div className="mx-3 h-[3px]">
          <div
            data-testid={`upload-group-${group.batchId}-progress`}
            role="progressbar"
            aria-label={group.folderName}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress.percent}
            className="h-full bg-brand-primary/40 transition-all duration-200"
            style={{ width: `${String(progress.percent)}%` }}
          />
        </div>
      )}

      <div id={listId}>
        {open && (
          // Indented + hairline, so a nested row still reads as "inside this
          // folder" without a second icon column.
          <ul className="pl-6 border-l-[3px] border-gray-200 dark:border-white/10 ml-5">
            {group.jobs.map((job) => (
              <UploadJobRow key={job.id} job={job} t={t} />
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}
