import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";

import { useUploads } from "../../../../hooks/useUploads";
import { subscribeUploadPanelRequest } from "../../../../utils/uploadPanelRequest";
import {
  effectiveUploadFabCorner,
  loadUploadFabBehavior,
  loadUploadFabCorner,
  loadUploadFabDismissed,
  saveUploadFabDismissed,
  type UploadFabBehavior,
  type UploadFabCorner,
} from "../../../../utils/uploadFabPosition";
import { UploadPanel } from "../UploadPanel";
import { UploadConflictDialog } from "./UploadConflictDialog";
import { UploadFab } from "./UploadFab";

/**
 * The two upload surfaces that must survive a folder change: the floating
 * bubble and the panel.
 *
 * Everything that subscribes to the queue lives in THIS component, not in
 * `MainContent`. `useUploads` re-renders on every progress notify (coalesced to
 * ~2/s per file); doing that inside `MainContent` would re-render the listing,
 * the header and the toolbars for a byte counter. Here the churn stops at a
 * button and a panel, exactly like `DownloadFab`/`DownloadPanel` stay out of
 * the listing's render path.
 *
 * The panel's open flag is local for the same reason it is local in the
 * download pair: closing the panel (or unmounting it) must never touch a
 * running job. The header menu cannot reach a local flag through props, so it
 * publishes `requestUploadPanel()` on a one-line bus (see `uploadPanelRequest`);
 * the subscription below is the only listener.
 *
 * The bubble is visible whenever the queue still holds a row — in flight,
 * failed, or finished (`succeeded`/`cancelled`) history — so a closed panel can
 * always be reopened to review the upload history. It hides when the queue is
 * empty (nothing enqueued yet, or "Clear completed" removed the last row),
 * while the panel is open, when the FAB behaviour setting is "hidden", or
 * after the user hides the FAB from the panel footer. Header close / Escape
 * only close the panel; footer hide hides the FAB and persists across restarts
 * without touching a running job. A newly queued job clears the footer-hide
 * flag, and the existing `requestUploadPanel()` bus (upload menu → "View
 * upload progress", Telegram copy) opens the panel again — centred behind a
 * dimmed backdrop while the FAB is hidden. The footer hide action is only
 * offered while the panel was opened from the bubble; a panel opened through
 * the request bus has no FAB click to hide. The badge keeps its original
 * meaning: jobs that still need attention (in flight + failed).
 */
interface UploadSurfacesProps {
  t: TFunction;
  /** False hides the upload bubble/panel (read-only shared folder). */
  canUpload?: boolean;
}

/** Null means closed; otherwise the control that opened the panel. */
type UploadPanelOpenSource = "fab" | "menu";

export function UploadSurfaces({ t, canUpload = true }: UploadSurfacesProps) {
  const { jobs, activeCount, aggregateBytesPerSec } = useUploads();
  const [openSource, setOpenSource] = useState<UploadPanelOpenSource | null>(
    null,
  );
  const isPanelOpen = openSource !== null;
  const [isDismissed, setIsDismissed] = useState(() =>
    loadUploadFabDismissed(),
  );
  const [corner, setCorner] = useState<UploadFabCorner>(() =>
    loadUploadFabCorner(),
  );
  const [behavior] = useState<UploadFabBehavior>(() => loadUploadFabBehavior());
  const seenJobIdsRef = useRef<Set<string> | null>(null);
  if (seenJobIdsRef.current === null) {
    seenJobIdsRef.current = new Set(jobs.map((job) => job.id));
  }

  // `useUploads` already hands over the rows, so the failed count is a filter
  // here instead of a second queue subscription.
  const failedCount = jobs.filter((job) => job.status === "failed").length;
  const attentionCount = activeCount + failedCount;
  const failedOnly = activeCount === 0 && failedCount > 0;
  // Any row — including finished history — keeps the way back to the panel.
  const hasJobs = jobs.length > 0;
  // Copy jobs (Telegram -> Drive and Drive -> Telegram) still need the
  // transfer panel inside read-only roots where ordinary uploads are disabled.
  const hasCopyJobs = jobs.some(
    (job) => job.kind === "telegramCopy" || job.kind === "driveToTelegram",
  );

  // A newly queued upload always brings the floating control back, even if
  // the user hid it earlier via the footer (persisted across restarts).
  useEffect(() => {
    const seen = seenJobIdsRef.current;
    if (!seen) return;
    let foundNew = false;
    for (const job of jobs) {
      if (!seen.has(job.id)) {
        seen.add(job.id);
        foundNew = true;
      }
    }
    if (foundNew && isDismissed) {
      setIsDismissed(false);
      saveUploadFabDismissed(false);
    }
  }, [jobs, isDismissed]);

  useEffect(
    () =>
      subscribeUploadPanelRequest(() => {
        setOpenSource("menu");
      }),
    [],
  );

  const isFabHidden = isDismissed || behavior === "hidden";
  const effectiveCorner = effectiveUploadFabCorner(behavior, corner);

  const hideFab = () => {
    setOpenSource(null);
    setIsDismissed(true);
    saveUploadFabDismissed(true);
  };

  if (!canUpload && !hasCopyJobs) return null;

  return (
    <>
      <UploadFab
        visible={hasJobs && !isPanelOpen && !isFabHidden}
        onClick={() => {
          setOpenSource("fab");
        }}
        badge={attentionCount > 0 ? String(attentionCount) : undefined}
        badgeTone={failedOnly ? "danger" : "brand"}
        label={t("upload.title")}
        corner={effectiveCorner}
        onCornerChange={setCorner}
        behavior={behavior}
      />
      <UploadPanel
        open={isPanelOpen}
        onClose={() => {
          setOpenSource(null);
        }}
        onHideFab={hideFab}
        canHideFab={openSource === "fab"}
        jobs={jobs}
        aggregateBytesPerSec={aggregateBytesPerSec}
        t={t}
        anchorCorner={effectiveCorner}
        centered={isFabHidden}
      />
      {/* Duplicate-name prompt: the host renders nothing unless the conflict
          coordinator has an active batch ("Ask each time" mode). */}
      <UploadConflictDialog />
    </>
  );
}
