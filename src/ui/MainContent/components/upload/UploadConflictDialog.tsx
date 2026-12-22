import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { MouseEvent } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { captureError } from "../../../../utils/errorLog";
import {
  MODAL_BACKDROP_CLASS,
  ModalPortal,
} from "../../../components/ModalPortal";
import {
  applyChoiceToAllRemaining,
  dismissActiveBatch,
  getUploadConflictSnapshot,
  resolveUploadConflict,
  subscribeUploadConflictPrompts,
  type UploadConflictBatchSnapshot,
  type UploadConflictChoice,
} from "../../../../utils/uploadConflictCoordinator";

/**
 * Slice 5: the "Ask each time" duplicate-name dialog.
 *
 * The host renders nothing until the coordinator has an active batch, then
 * shows ONE modal for that whole batch. Every action either resolves the
 * current conflict or (when "apply to all" is ticked) the current and every
 * remaining conflict of the batch through `applyChoiceToAllRemaining`, which
 * includes the current item. Dismiss paths (Esc, X, backdrop) call
 * `dismissActiveBatch()` = skip every remaining conflict of the active batch;
 * the coordinator then activates the next queued batch, so the same modal
 * keeps rendering the next batch without a close/reopen flicker.
 *
 * Each batch is sequential: the active batch is the coordinator's `activeBatch`,
 * whose `currentUploadId`/`remaining` already exclude already-resolved items.
 * The apply-all checkbox is keyed by `batchId`, so it starts unchecked for
 * every new batch without an effect.
 */

const LOG_SOURCE = "uploadConflictDialog";

const ACTIONS = [
  {
    choice: "skip",
    labelKey: "upload.conflict.skip_label",
    descKey: "upload.conflict.skip_desc",
    testId: "upload-conflict-skip",
  },
  {
    choice: "replace",
    labelKey: "upload.conflict.replace_label",
    descKey: "upload.conflict.replace_desc",
    testId: "upload-conflict-replace",
  },
  {
    choice: "keepBoth",
    labelKey: "upload.conflict.keep_both_label",
    descKey: "upload.conflict.keep_both_desc",
    testId: "upload-conflict-keep-both",
  },
] as const;

/**
 * Coordinator actions are synchronous and documented never to throw, but a
 * broken listener/state here must not crash the React tree: log a warn entry
 * with context instead of swallowing silently.
 */
function runConflictAction(label: string, action: () => boolean): void {
  try {
    action();
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `conflict-dialog-${label}-failed:${
        err instanceof Error || err instanceof DOMException
          ? err.name
          : "unknown"
      }`,
    });
  }
}

export function UploadConflictDialog() {
  const snapshot = useSyncExternalStore(
    subscribeUploadConflictPrompts,
    getUploadConflictSnapshot,
  );
  const batch = snapshot.activeBatch;
  if (batch === null) return null;
  return <UploadConflictDialogContent batch={batch} />;
}

function UploadConflictDialogContent({
  batch,
}: {
  batch: UploadConflictBatchSnapshot;
}) {
  const { t } = useTranslation();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const countId = `${baseId}-count`;
  const skipRef = useRef<HTMLButtonElement>(null);
  const [applyAllForBatch, setApplyAllForBatch] = useState<{
    batchId: string;
    checked: boolean;
  } | null>(null);

  const applyAll =
    applyAllForBatch !== null &&
    applyAllForBatch.batchId === batch.batchId &&
    applyAllForBatch.checked;

  const current =
    batch.items.find((item) => item.uploadId === batch.currentUploadId) ??
    batch.remaining[0];

  const dismiss = useCallback(() => {
    runConflictAction("dismiss", dismissActiveBatch);
  }, []);

  // Escape = skip every remaining conflict in the active batch. Window CAPTURE
  // so the press cannot reach the layers behind the modal (APG dialog-modal),
  // same contract as ConfirmDialog.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      dismiss();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [dismiss]);

  // APG dialog-modal focus return: remember the invoker while this modal is
  // mounted, restore it on close/unmount. Skip body/html and detached nodes.
  useEffect(() => {
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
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
  }, []);

  // Initial focus goes to the least destructive action (Skip). Declared AFTER
  // the invoker snapshot effect so the snapshot sees the real invoker.
  useEffect(() => {
    skipRef.current?.focus();
  }, []);

  if (current === undefined) return null;

  const totalCount = batch.items.length;
  const pendingCount = batch.pendingCount;

  function handleChoice(choice: UploadConflictChoice): void {
    if (applyAll) {
      runConflictAction(`apply-all-${choice}`, () =>
        applyChoiceToAllRemaining(choice),
      );
      return;
    }
    if (current === undefined) return;
    runConflictAction(`resolve-${choice}`, () =>
      resolveUploadConflict(current.uploadId, choice),
    );
  }

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    // Only close when the backdrop itself (not the dialog) was clicked.
    if (e.target === e.currentTarget) dismiss();
  }

  return (
    <ModalPortal>
      <div
        className={`${MODAL_BACKDROP_CLASS} px-4`}
        role="presentation"
        onClick={handleBackdropClick}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={countId}
          className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-lg max-h-[90vh] overflow-y-auto shadow-2xl flex flex-col gap-5 animate-in zoom-in-95 duration-200"
        >
          <div className="flex items-start justify-between gap-4">
            <h3
              id={titleId}
              className="text-lg font-bold text-gray-900 dark:text-white"
            >
              {t("upload.conflict.title")}
            </h3>
            <button
              type="button"
              data-testid="upload-conflict-close"
              onClick={dismiss}
              aria-label={t("common.close")}
              className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <p id={countId} className="text-sm text-gray-600 dark:text-gray-300">
            {t("upload.conflict.count", { count: totalCount })}
            {" · "}
            {t("upload.conflict.remaining", { count: pendingCount })}
          </p>

          <div className="rounded-xl border border-gray-200 dark:border-[#2a2b2f] bg-gray-50 dark:bg-[#222327] p-4 flex flex-col gap-3">
            <div>
              <div className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t("upload.conflict.current_label")}
              </div>
              <div className="text-sm font-semibold text-gray-900 dark:text-white break-all">
                {current.fileName}
              </div>
            </div>
            <div>
              <div className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t("upload.conflict.existing_label")}
              </div>
              <div className="text-sm text-gray-800 dark:text-gray-200 break-all">
                {current.existingName}
              </div>
            </div>
            {current.identical && (
              <div
                role="status"
                data-testid="upload-conflict-identical"
                className="self-start rounded-full bg-amber-100 dark:bg-amber-950/60 px-3 py-1 text-xs font-medium text-amber-800 dark:text-amber-300"
              >
                {t("upload.conflict.identical")}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            {ACTIONS.map((action) => {
              const descId = `${baseId}-${action.choice}-desc`;
              return (
                <button
                  key={action.choice}
                  ref={action.choice === "skip" ? skipRef : undefined}
                  type="button"
                  data-testid={action.testId}
                  aria-label={t(action.labelKey)}
                  aria-describedby={descId}
                  onClick={() => {
                    handleChoice(action.choice);
                  }}
                  className="w-full text-left px-4 py-3 rounded-xl border border-gray-200 dark:border-[#2a2b2f] hover:bg-gray-50 dark:hover:bg-[#2a2b2f] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
                >
                  <span className="block text-sm font-semibold text-gray-900 dark:text-white">
                    {t(action.labelKey)}
                  </span>
                  <span
                    id={descId}
                    className="block text-xs text-gray-500 dark:text-gray-400 mt-0.5"
                  >
                    {t(action.descKey)}
                  </span>
                </button>
              );
            })}
          </div>

          <label className="flex items-start gap-2.5 text-sm text-gray-700 dark:text-gray-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={applyAll}
              onChange={(e) => {
                setApplyAllForBatch({
                  batchId: batch.batchId,
                  checked: e.target.checked,
                });
              }}
              className="mt-0.5 h-4 w-4 rounded border-gray-300 accent-brand-primary"
            />
            <span>{t("upload.conflict.apply_all")}</span>
          </label>
        </div>
      </div>
    </ModalPortal>
  );
}
