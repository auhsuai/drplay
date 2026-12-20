import type {
  EpisodeDriveFile,
  EpisodeEntry,
} from "../../../audioEditor/episodeScan";
import type { DashboardSettings } from "../../../audioEditor/settings";

export interface AudioEditorDashboardProps {
  settings: DashboardSettings;
  onChange: (patch: Partial<DashboardSettings>) => void;
  token?: string | null | undefined;
  onOpenEpisode?: (
    entry: EpisodeEntry,
    files: { source: EpisodeDriveFile; dub: EpisodeDriveFile },
  ) => void;
  /** Episode currently loaded in the editor workspace; derived, never persisted. */
  selectedEpisode?: number | null | undefined;
}

export interface DashboardEpisodeRow {
  key: string;
  episode: number;
  output: string;
  entry: EpisodeEntry | null;
  sample: { hasSource: boolean; hasDub: boolean } | null;
}

export type DashboardScanError = "sign_in" | "failed";
