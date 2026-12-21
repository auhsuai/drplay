import { useCallback, useRef } from "react";
import type { SourceDownloadSession } from "../../../../audioEditor/driveDownload";
import type { Edl } from "../../../../audioEditor/edl";
import { dispatchEpisodeStatus } from "../../../../audioEditor/episodeStatus";
import { buildExportRenderRequest } from "../../../../audioEditor/exportOptions";
import { exportArtifactToDrive } from "../../../../audioEditor/exportFlow";
import { discardExport, renderExport } from "../../../../audioEditor/native";
import { formatEpisodeFileName } from "../../../../audioEditor/settings";
import type { DashboardSettings } from "../../../../audioEditor/settings";
import { captureError } from "../../../../utils/errorLog";
import {
  showErrorToast,
  showInfoToast,
  showSuccessToast,
} from "../../../../utils/simpleToast";
import {
  editableContentSignature,
  errorMessage,
  errorText,
} from "../editorModel";
import { formatExportSuccessMessage, resolveExportStart } from "../exportModel";
import type { ExportBaseline } from "./types";

export interface UseExportInput {
  onExport: (() => void) | undefined;
  reimportBlockingRef: { current: boolean };
  edlRef: { current: Edl };
  dashboardSettingsRef: { current: DashboardSettings };
  episodeNumberRef: { current: number | null };
  sessionsRef: { current: SourceDownloadSession[] };
  exportBaselineRef: { current: ExportBaseline | null };
}

export function useExport({
  onExport,
  reimportBlockingRef,
  edlRef,
  dashboardSettingsRef,
  episodeNumberRef,
  sessionsRef,
  exportBaselineRef,
}: UseExportInput) {
  const exportBusyRef = useRef(false);

  const runExport = useCallback(async (): Promise<void> => {
    const decision = resolveExportStart({
      reimportBlocking: reimportBlockingRef.current,
      hasOnExport: onExport !== undefined,
      exportBusy: exportBusyRef.current,
      currentEdl: edlRef.current,
      dashboardSettings: dashboardSettingsRef.current,
      episode: episodeNumberRef.current,
    });
    if (decision.kind === "noop") return;
    if (decision.kind === "delegate") {
      onExport?.();
      return;
    }
    if (decision.kind === "error") {
      showErrorToast(decision.message);
      return;
    }
    const { currentEdl, settings, exportFolderId, episode } = decision;
    exportBusyRef.current = true;
    try {
      const sessions = sessionsRef.current;
      if (sessions.length > 0) {
        await Promise.all(sessions.map((session) => session.start()));
        const failure = sessions
          .map((session) => session.getFailure())
          .find((item) => item !== null);
        if (failure) {
          throw new Error(failure.message);
        }
      }
      const request = buildExportRenderRequest(currentEdl, settings);
      const artifact = await renderExport(request);
      const fileName = formatEpisodeFileName(settings, episode);
      const outcome = await exportArtifactToDrive({
        artifact,
        fileName,
        parentId: exportFolderId,
      });
      if (outcome.status === "uploaded") {
        dispatchEpisodeStatus(episode, "EXPORT_CONFIRMED");
        if (episodeNumberRef.current === episode) {
          const exportedSignature = editableContentSignature(currentEdl);
          exportBaselineRef.current = {
            signature: exportedSignature,
            clean: true,
          };
          if (editableContentSignature(edlRef.current) !== exportedSignature) {
            dispatchEpisodeStatus(episode, "EDIT");
          }
        }
        showSuccessToast(
          formatExportSuccessMessage(outcome.name, artifact.clippedSamples),
        );
        void discardExport(artifact.path).catch((err: unknown) => {
          void captureError({
            level: "warn",
            source: "audioEditorExport",
            message: `discard-export-failed: ${errorMessage(err)}`,
          });
        });
      } else {
        showInfoToast("Export skipped: a file with this name already exists");
        void discardExport(artifact.path).catch(() => undefined);
      }
    } catch (err: unknown) {
      const message = errorText(err);
      void captureError({
        level: "warn",
        source: "audioEditorExport",
        message: `export-failed: ${message}`,
      });
      showErrorToast(`Export failed: ${message}`);
    } finally {
      exportBusyRef.current = false;
    }
  }, [
    onExport,
    dashboardSettingsRef,
    edlRef,
    episodeNumberRef,
    exportBaselineRef,
    reimportBlockingRef,
    sessionsRef,
  ]);

  return { runExport };
}
