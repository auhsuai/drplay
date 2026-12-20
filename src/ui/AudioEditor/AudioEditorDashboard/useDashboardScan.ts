import { useEffect, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import {
  formatEpisodeFileName,
  type DashboardSettings,
} from "../../../audioEditor/settings";
import { SAMPLE_EPISODES } from "../../../audioEditor/sampleProject";
import {
  groupEpisodes,
  loadEpisodeCache,
  scanEpisodes,
  type EpisodeDriveFile,
  type EpisodeEntry,
} from "../../../audioEditor/episodeScan";
import type { DashboardEpisodeRow, DashboardScanError } from "./types";

export function scanErrorLabel(t: TFunction, code: DashboardScanError): string {
  return code === "sign_in"
    ? t("audio_editor_dashboard.scan_sign_in_required")
    : t("audio_editor_dashboard.scan_failed");
}

export function useDashboardScan({
  settings,
  hasFolders,
  token,
}: {
  settings: DashboardSettings;
  hasFolders: boolean;
  token?: string | null | undefined;
}): {
  episodeRows: DashboardEpisodeRow[];
  scannedAt: number | null;
  isScanning: boolean;
  scanError: DashboardScanError | null;
} {
  const [realEpisodes, setRealEpisodes] = useState<EpisodeEntry[] | null>(null);
  const [scannedAt, setScannedAt] = useState<number | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState<DashboardScanError | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const aborted = () => controller.signal.aborted;
    const run = async () => {
      await Promise.resolve();
      if (aborted()) return;
      if (!hasFolders) {
        setRealEpisodes(null);
        setScannedAt(null);
        setIsScanning(false);
        setScanError(null);
        return;
      }
      const cached = loadEpisodeCache(
        settings.sourceFolderId,
        settings.dubFolderId,
      );
      if (cached) {
        setRealEpisodes(cached.episodes);
        setScannedAt(cached.scannedAt);
      }
      setScanError(null);
      if (!token) {
        setIsScanning(false);
        if (!cached) {
          setRealEpisodes(null);
          setScanError("sign_in");
        }
        return;
      }
      let sourceFiles: EpisodeDriveFile[] = [];
      let dubFiles: EpisodeDriveFile[] = [];
      setIsScanning(true);
      try {
        const result = await scanEpisodes({
          token,
          sourceFolderId: settings.sourceFolderId,
          dubFolderId: settings.dubFolderId,
          exportFolderId: settings.exportFolderId.trim() || undefined,
          pattern: settings.episodePattern,
          signal: controller.signal,
          onProgress: (partial) => {
            if (aborted()) return;
            if (partial.folder === "source") sourceFiles = partial.files;
            else if (partial.folder === "dub") dubFiles = partial.files;
            else return;
            if (sourceFiles.length > 0 || dubFiles.length > 0) {
              setRealEpisodes(
                groupEpisodes(sourceFiles, dubFiles, settings.episodePattern),
              );
            }
          },
        });
        if (aborted()) return;
        setRealEpisodes(result.episodes);
        setScannedAt(result.scannedAt);
        setIsScanning(false);
      } catch {
        if (aborted()) return;
        setIsScanning(false);
        setScanError("failed");
      }
    };
    void run();
    return () => {
      controller.abort();
    };
  }, [
    hasFolders,
    settings.sourceFolderId,
    settings.dubFolderId,
    settings.exportFolderId,
    settings.episodePattern,
    token,
  ]);

  const episodeRows = useMemo<DashboardEpisodeRow[]>(() => {
    if (!hasFolders) {
      return SAMPLE_EPISODES.map((item) => ({
        key: `sample-${String(item.episode)}`,
        episode: item.episode,
        output: formatEpisodeFileName(settings, item.episode),
        entry: null,
        sample: { hasSource: item.hasSource, hasDub: item.hasDub },
      }));
    }
    return (realEpisodes ?? []).map((entry) => ({
      key: `real-${String(entry.episode)}`,
      episode: entry.episode,
      output: formatEpisodeFileName(settings, entry.episode),
      entry,
      sample: null,
    }));
  }, [hasFolders, realEpisodes, settings]);

  return { episodeRows, scannedAt, isScanning, scanError };
}
