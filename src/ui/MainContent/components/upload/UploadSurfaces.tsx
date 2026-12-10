import { useState } from "react";
import type { TFunction } from "i18next";

import { useUploads } from "../../../../hooks/useUploads";
import { UploadPanel } from "../UploadPanel";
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
 * running job.
 */
interface UploadSurfacesProps {
  t: TFunction;
}

export function UploadSurfaces({ t }: UploadSurfacesProps) {
  const { jobs, activeCount, aggregateBytesPerSec } = useUploads();
  const [isPanelOpen, setIsPanelOpen] = useState(false);

  return (
    <>
      <UploadFab
        visible={activeCount > 0 && !isPanelOpen}
        onClick={() => {
          setIsPanelOpen(true);
        }}
        badge={activeCount > 0 ? String(activeCount) : undefined}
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
    </>
  );
}
