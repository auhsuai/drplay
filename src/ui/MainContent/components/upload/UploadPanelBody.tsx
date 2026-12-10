import type { TFunction } from "i18next";
import { useState } from "react";

import type { UploadJob } from "../../../../utils/uploadQueue";
import { UploadJobRow } from "./UploadJobRow";
import { UploadPanelSummary } from "./UploadPanelSummary";
import { panelDisplayModel } from "./uploadPanelModel";

/**
 * The upload panel's scrollable body (P10): the summary line, then either the
 * rows the user asked for or the ones that still need attention.
 *
 * It owns the "Show details" flag, and it owns it HERE rather than in
 * `UploadPanel` for one deliberate reason: the panel renders `null` while
 * closed, so this component unmounts on close and every reopening starts
 * folded. No effect has to reset the flag on a prop change, and an expansion
 * cannot leak into the next session.
 *
 * Which rows: with the queue still moving, all of them (`summary === null`).
 * Once it settles, the panel collapses and only the failed rows stay — a
 * failure is never hidden, because its row owns the retry button.
 */
interface UploadPanelBodyProps {
  jobs: UploadJob[];
  t: TFunction;
}

export function UploadPanelBody({ jobs, t }: UploadPanelBodyProps) {
  const [showAll, setShowAll] = useState(false);
  const display = panelDisplayModel(jobs);
  const listJobs =
    display.summary === null || showAll ? jobs : display.listJobs;

  return (
    <>
      {display.summary !== null && (
        <UploadPanelSummary
          summary={display.summary}
          done={display.done}
          failed={display.failed}
          total={display.total}
          expanded={showAll}
          onToggle={() => {
            setShowAll((previous) => !previous);
          }}
          t={t}
        />
      )}
      {listJobs.length > 0 && (
        <ul>
          {listJobs.map((job) => (
            <UploadJobRow key={job.id} job={job} t={t} />
          ))}
        </ul>
      )}
    </>
  );
}
