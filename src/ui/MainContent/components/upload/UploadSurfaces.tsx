import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";

import { useUploads } from "../../../../hooks/useUploads";
import { subscribeUploadPanelRequest } from "../../../../utils/uploadPanelRequest";
import {
  loadUploadFabCorner,
  loadUploadFabDismissed,
  saveUploadFabDismissed,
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
 * while the panel is open, or after the user dismisses the control (close
 * button / Escape). Dismissal hides the bubble + panel without touching a
 * running job and persists across restarts; a newly queued job clears it, and
 * the existing `requestUploadPanel()` bus (upload menu → "View upload
 * progress", Telegram copy) opens the panel again. The badge keeps its
 * original meaning: jobs that still need attention (in flight + failed).
 */
interface UploadSurfacesProps {
  t: TFunction;
  /** False hides the upload bubble/panel (read-only shared folder). */
  canUpload?: boolean;
}

export function UploadSurfaces({ t, canUpload = true }: UploadSurfacesProps) {
  const { jobs, activeCount, aggregateBytesPerSec } = useUploads();
  const [isPanelOpen, setIsPanelOpen] = useState(false);
  const [isDismissed, setIsDismissed] = useState(() =>
    loadUploadFabDismissed(),
  );
  const [corner, setCorner] = useState<UploadFabCorner>(() =>
    loadUploadFabCorner(),
  );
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
  // Copy jobs (Telegram -> Drive) still need the transfer panel inside
  // read-only Telegram roots where ordinary uploads are disabled.
  const hasCopyJobs = jobs.some((job) => job.kind === "telegramCopy");

  // A newly queued upload always brings the floating control back, even if
  // the user dismissed it earlier (persisted across restarts).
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
        setIsDismissed(false);
        saveUploadFabDismissed(false);
        setIsPanelOpen(true);
      }),
    [],
  );

  const dismissControl = () => {
    setIsPanelOpen(false);
    setIsDismissed(true);
    saveUploadFabDismissed(true);
  };

  if (!canUpload && !hasCopyJobs) return null;

  return (
    <>
      <UploadFab
        visible={hasJobs && !isPanelOpen && !isDismissed}
        onClick={() => {
          setIsPanelOpen(true);
        }}
        badge={attentionCount > 0 ? String(attentionCount) : undefined}
        badgeTone={failedOnly ? "danger" : "brand"}
        label={t("upload.title")}
        corner={corner}
        onCornerChange={setCorner}
      />
      <UploadPanel
        open={isPanelOpen}
        onClose={dismissControl}
        jobs={jobs}
        aggregateBytesPerSec={aggregateBytesPerSec}
        t={t}
        anchorCorner={corner}
      />
      {/* Duplicate-name prompt: the host renders nothing unless the conflict
          coordinator has an active batch ("Ask each time" mode). */}
      <UploadConflictDialog />
    </>
  );
}
