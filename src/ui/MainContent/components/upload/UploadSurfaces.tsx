import { useEffect, useState } from "react";
import type { TFunction } from "i18next";

import { useUploads } from "../../../../hooks/useUploads";
import { subscribeUploadPanelRequest } from "../../../../utils/uploadPanelRequest";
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
 * always be reopened to review the upload history. It hides only when the queue
 * is empty (nothing enqueued yet, or "Clear completed" removed the last row)
 * or while the panel is open. The badge keeps its original meaning: jobs that
 * still need attention (in flight + failed).
 */
interface UploadSurfacesProps {
  t: TFunction;
  /** False hides the upload bubble/panel (read-only shared folder). */
  canUpload?: boolean;
}

export function UploadSurfaces({ t, canUpload = true }: UploadSurfacesProps) {
  const { jobs, activeCount, aggregateBytesPerSec } = useUploads();
  const [isPanelOpen, setIsPanelOpen] = useState(false);

  // `useUploads` already hands over the rows, so the failed count is a filter
  // here instead of a second queue subscription.
  const failedCount = jobs.filter((job) => job.status === "failed").length;
  const attentionCount = activeCount + failedCount;
  // Any row — including finished history — keeps the way back to the panel.
  const hasJobs = jobs.length > 0;
  // Copy jobs (Telegram -> Drive) still need the transfer panel inside
  // read-only Telegram roots where ordinary uploads are disabled.
  const hasCopyJobs = jobs.some((job) => job.kind === "telegramCopy");

  useEffect(
    () =>
      subscribeUploadPanelRequest(() => {
        setIsPanelOpen(true);
      }),
    [],
  );

  if (!canUpload && !hasCopyJobs) return null;

  return (
    <>
      <UploadFab
        visible={hasJobs && !isPanelOpen}
        onClick={() => {
          setIsPanelOpen(true);
        }}
        badge={attentionCount > 0 ? String(attentionCount) : undefined}
        label={t("upload.title")}
      />
      <UploadPanel
        open={isPanelOpen}
        onClose={() => {
          setIsPanelOpen(false);
        }}
        jobs={jobs}
        aggregateBytesPerSec={aggregateBytesPerSec}
        t={t}
      />
      {/* Duplicate-name prompt: the host renders nothing unless the conflict
          coordinator has an active batch ("Ask each time" mode). */}
      <UploadConflictDialog />
    </>
  );
}
