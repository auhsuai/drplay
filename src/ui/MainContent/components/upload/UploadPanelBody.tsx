import type { TFunction } from "i18next";
import { useState } from "react";

import type { UploadJob } from "../../../../utils/uploadQueue";
import { UploadFolderGroup } from "./UploadFolderGroup";
import { UploadJobRow } from "./UploadJobRow";
import { UploadPanelSummary } from "./UploadPanelSummary";
import { groupUploadJobs, panelDisplayModel } from "./uploadPanelModel";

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
 *
 * P12c2: the rows are folded by folder pick first (`groupUploadJobs`). The
 * grouping preserves the queue's own order and is applied to whatever rows this
 * body decided to show, so "partial" (failed rows only) keeps its meaning: a
 * failed file that came from a folder is grouped, and its group auto-opens.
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
  // Folder picks first-class: one header per `batchId` instead of fifty rows
  // that cannot say which pick they came from. Loose files stay loose.
  const groups = groupUploadJobs(listJobs);

  return (
    <>
      {display.summary !== null && (
        <UploadPanelSummary
          summary={display.summary}
          done={display.done}
          failed={display.failed}
          skipped={display.skipped}
          total={display.total}
          expanded={showAll}
          onToggle={() => {
            setShowAll((previous) => !previous);
          }}
          t={t}
        />
      )}
      {groups.entries.length > 0 && (
        <ul>
          {/* Entries, not "folders then loose": the body renders the recorded
              order of picks, so a folder uploaded between two loose files does
              not jump to the top of the panel. */}
          {groups.entries.map((entry) =>
            entry.kind === "folder" ? (
              <UploadFolderGroup
                key={`folder-${entry.group.batchId}`}
                group={entry.group}
                t={t}
              />
            ) : (
              <UploadJobRow key={entry.job.id} job={entry.job} t={t} />
            ),
          )}
        </ul>
      )}
    </>
  );
}
