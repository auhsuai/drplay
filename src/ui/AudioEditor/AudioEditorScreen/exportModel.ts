import type { Edl } from "../../../audioEditor/edl";
import {
  normalizeDashboardSettings,
  type DashboardSettings,
} from "../../../audioEditor/settings";

export interface ResolveExportStartInput {
  reimportBlocking: boolean;
  hasOnExport: boolean;
  exportBusy: boolean;
  currentEdl: Edl;
  dashboardSettings: DashboardSettings;
  episode: number | null;
}

export type ExportStartDecision =
  | { kind: "noop" }
  | { kind: "delegate" }
  | { kind: "error"; message: string }
  | {
      kind: "proceed";
      currentEdl: Edl;
      settings: DashboardSettings;
      exportFolderId: string;
      episode: number;
    };

export function resolveExportStart(
  input: ResolveExportStartInput,
): ExportStartDecision {
  if (input.reimportBlocking) return { kind: "noop" };
  if (input.hasOnExport) return { kind: "delegate" };
  if (input.exportBusy) return { kind: "noop" };
  if (!input.currentEdl.clips.some((clip) => clip.sourceId)) {
    return { kind: "error", message: "Open an episode before exporting" };
  }
  const settings = normalizeDashboardSettings(input.dashboardSettings);
  const exportFolderId = settings.exportFolderId.trim();
  if (!exportFolderId) {
    return {
      kind: "error",
      message: "Choose an export folder in Dashboard before exporting",
    };
  }
  const episode = input.episode;
  if (episode === null) {
    return {
      kind: "error",
      message: "Open an episode from Dashboard before exporting",
    };
  }
  return {
    kind: "proceed",
    currentEdl: input.currentEdl,
    settings,
    exportFolderId,
    episode,
  };
}

export function formatExportSuccessMessage(
  name: string,
  clippedSamples: number,
): string {
  const clipped =
    clippedSamples > 0 ? ` (${String(clippedSamples)} samples clipped)` : "";
  return `Exported ${name}${clipped}`;
}
