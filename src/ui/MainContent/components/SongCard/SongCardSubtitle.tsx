import React from "react";
import { useTranslation } from "react-i18next";
import type { DriveItem } from "../../../../types";
import type { ListColumnsConfig } from "../../../../utils/listColumnsConfig";
import type { SongCardMeta } from "../../hooks/useSongCardMetadata";
import { UnknownValue } from "../../../components/UnknownValue";
import { formatDuration } from "../../utils/formatDuration";
import { getListFieldValue } from "../listFieldRegistry";
import { manifestErrorKey } from "../../../../utils/telegramManifest";
import { sourceLabelKey } from "../../../../utils/sourceLabels";
import { parseTelegramTopicFolderId } from "../../../../utils/telegramTrackMapping";
import {
  formatFolderPathTail,
  isPathHistorySource,
  splitFolderPath,
} from "../../../../utils/folderDisplayPath";

// The subtitle row under the filename (folder label, or a file's
// "artist • duration"): one shared slot so the two branches cannot drift.
const SUBTITLE_ROW_CLASS =
  "flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400 mt-0.5 min-w-0";
const NEW_BADGE_CLASS =
  "shrink-0 rounded-full bg-brand-primary/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-brand-text dark:bg-brand-primary/20";

interface SongCardSubtitleProps {
  item: DriveItem;
  meta: SongCardMeta;
  columnsConfig: ListColumnsConfig;
  filePath: string | undefined;
  resolvedFolderPath?: string | undefined;
  needsLogin: boolean;
  historyMetadata: boolean | undefined;
}

// Telegram topic rows resolve to the channel root; the topic title is only on
// the track's parentName, so append it once to show channel/topic without
// inventing any missing folder level.
function appendTelegramTopic(
  path: string,
  parentId: string,
  parentName: string,
): string {
  if (parentName === "") return path;
  if (parseTelegramTopicFolderId(parentId) === null) return path;
  const segments = splitFolderPath(path);
  if (segments[segments.length - 1] === parentName) return path;
  return `${path} / ${parentName}`;
}

export function SongCardSubtitle({
  item,
  meta,
  columnsConfig,
  filePath,
  resolvedFolderPath,
  needsLogin,
  historyMetadata,
}: SongCardSubtitleProps) {
  const { t } = useTranslation();
  const itemSource = item.sourceKind ?? item.trackInfo?.source;
  const historySourceLabel = t(sourceLabelKey(itemSource));
  const ownShowTitle = item.trackInfo?.showTitle?.trim() ?? "";
  const parentName = item.trackInfo?.parentName?.trim() ?? "";
  const parentId = item.trackInfo?.parentId?.trim() ?? "";
  const historyTitle =
    ownShowTitle !== ""
      ? ownShowTitle
      : itemSource === "source3" || item.trackInfo?.source3 !== undefined
        ? undefined
        : parentName || undefined;
  const showHistoryMetadata = historyMetadata === true;
  const pathHistorySource = isPathHistorySource(itemSource);
  const resolvedPath = resolvedFolderPath?.trim() ?? "";
  const historyPathRaw = pathHistorySource
    ? resolvedPath !== ""
      ? itemSource === "telegram"
        ? appendTelegramTopic(resolvedPath, parentId, parentName)
        : resolvedPath
      : historyTitle
    : undefined;
  const historyPathDisplay =
    historyPathRaw !== undefined ? formatFolderPathTail(historyPathRaw) : "";
  const showFolderPathMetadata =
    !item.isFolder &&
    !showHistoryMetadata &&
    pathHistorySource &&
    resolvedPath !== "";
  // Web sources store server/audio type labels in trackInfo.artist for the
  // play path and default download name; the folder row shows duration only.
  const isWebEpisodeSource =
    itemSource === "hhpanda" ||
    itemSource === "sieutamphim" ||
    itemSource === "source3";
  // Subtitle for FILES: the artist next to the duration on one line. The
  // artist comes from the same source the play path uses (meta.artist, then
  // the listing's trackInfo.artist — see onPlay in handleCardActivate), so
  // the row and the player bar can never disagree; whitespace-only counts as
  // absent. A 0/estimated duration is UNKNOWN and is simply omitted instead
  // of rendering a fake "–". Both halves unknown → no subtitle line at all
  // (no gap, no placeholder).
  const artistText = isWebEpisodeSource
    ? ""
    : item.sourceKind === "telegram"
      ? (item.trackInfo?.artist.trim() ?? "")
      : meta.loaded
        ? meta.artist?.trim() || item.trackInfo?.artist.trim() || ""
        : "";
  const durationText =
    meta.loaded && meta.duration > 0 && !meta.durationEstimated
      ? formatDuration(meta.duration)
      : "";
  const subtitle = [artistText, durationText].filter(Boolean).join(" • ");
  const trimmedFilePath = item.isFolder ? "" : (filePath?.trim() ?? "");
  // Configured metadata line replaces the default artist • duration line
  // (no duplicate fields); empty config keeps the existing subtitle exactly.
  const metadataEntries =
    !item.isFolder && columnsConfig.metadataFields.length > 0
      ? columnsConfig.metadataFields.map((fieldId) => ({
          fieldId,
          value: getListFieldValue(fieldId, { item, meta, t }),
        }))
      : [];
  const isNewHhpanda =
    !item.isFolder && item.trackInfo?.hhpanda?.isNew === true;
  const hhpandaNewCount = item.isFolder ? (item.hhpandaNewCount ?? 0) : 0;
  const isNewStp = !item.isFolder && item.trackInfo?.stp?.isNew === true;
  const stpNewCount = item.isFolder ? (item.stpNewCount ?? 0) : 0;
  const manifest = item.trackInfo?.telegramManifest;
  const manifestText =
    manifest === undefined
      ? ""
      : manifest.status === "incomplete"
        ? t("telegram.manifest.status_incomplete", {
            missing: manifest.missingCount,
            corrupt: manifest.corruptCount,
          })
        : manifest.status === "invalid"
          ? `${t("telegram.manifest.status_invalid")}: ${t(
              manifestErrorKey(manifest.errorCode),
            )}`
          : t("telegram.manifest.status_ok", { parts: manifest.partCount });
  return item.isFolder ? (
    <div className={SUBTITLE_ROW_CLASS}>
      <span className="truncate min-w-0">
        {needsLogin ? t("drive.needs_login") : t("drive.folders")}
      </span>
      {hhpandaNewCount > 0 ? (
        <span data-testid="hhpanda-show-new-badge" className={NEW_BADGE_CLASS}>
          {t("hhpanda.badge.new_count", { count: hhpandaNewCount })}
        </span>
      ) : null}
      {stpNewCount > 0 ? (
        <span data-testid="stp-show-new-badge" className={NEW_BADGE_CLASS}>
          {t("stp.badge.new_count", { count: stpNewCount })}
        </span>
      ) : null}
    </div>
  ) : showHistoryMetadata ||
    showFolderPathMetadata ||
    metadataEntries.length > 0 ||
    subtitle !== "" ||
    trimmedFilePath !== "" ||
    manifestText !== "" ||
    isNewHhpanda ||
    isNewStp ? (
    // One line: configured metadata fields joined by " · " when
    // any are chosen, else the existing "artist • duration" (or
    // whichever half is known), followed by the containing-folder
    // path on search file rows.
    <div data-testid="song-card-subtitle" className={SUBTITLE_ROW_CLASS}>
      {isNewHhpanda ? (
        <span
          data-testid="hhpanda-episode-new-badge"
          className={NEW_BADGE_CLASS}
        >
          {t("hhpanda.badge.new_episode")}
        </span>
      ) : null}
      {isNewStp ? (
        <span data-testid="stp-episode-new-badge" className={NEW_BADGE_CLASS}>
          {t("stp.badge.new_episode")}
        </span>
      ) : null}
      {manifestText !== "" ? (
        <span
          data-testid="song-card-manifest-status"
          className={`truncate text-[11px] font-medium ${
            manifest?.status === "invalid"
              ? "text-red-600 dark:text-red-400"
              : manifest?.status === "incomplete"
                ? "text-amber-600 dark:text-amber-400"
                : "text-gray-500 dark:text-gray-400"
          }`}
        >
          {manifestText}
        </span>
      ) : null}
      {showHistoryMetadata ? (
        // pr-2 (8px) + the row's LIST_GAP gap-4 (16px) = 24px clearance
        // before the nearest info column. Only the path/title truncates; the
        // source label and separator never shrink. dir=rtl + inner dir=ltr
        // clips the START of the path when narrow (keeps the last folders).
        <span
          data-testid="song-card-metadata"
          className="flex min-w-0 items-center pr-2 text-[11px] font-medium tracking-wide"
        >
          {pathHistorySource ? (
            historyPathRaw !== undefined && historyPathDisplay !== "" ? (
              <>
                <span
                  data-testid="song-card-history-path"
                  title={historyPathRaw}
                  dir="rtl"
                  className="min-w-0 truncate text-left"
                >
                  <span dir="ltr">{historyPathDisplay}</span>
                </span>
                <span aria-hidden="true" className="shrink-0">
                  {" · "}
                </span>
              </>
            ) : null
          ) : historyTitle !== undefined ? (
            <>
              <span
                data-testid="song-card-history-title"
                title={historyTitle}
                className="truncate min-w-0"
              >
                {historyTitle}
              </span>
              <span aria-hidden="true" className="shrink-0">
                {" · "}
              </span>
            </>
          ) : null}
          <span
            data-testid="song-card-history-source"
            className="shrink-0 whitespace-nowrap"
          >
            {historySourceLabel}
          </span>
        </span>
      ) : showFolderPathMetadata ? (
        <span
          data-testid="song-card-folder-path"
          title={resolvedPath}
          className="flex min-w-0 items-center pr-2 text-[11px] font-medium tracking-wide"
        >
          <span dir="rtl" className="min-w-0 truncate text-left">
            <span dir="ltr">{formatFolderPathTail(resolvedPath)}</span>
          </span>
        </span>
      ) : metadataEntries.length > 0 ? (
        <span
          data-testid="song-card-metadata-line"
          className="truncate text-[11px] font-medium tracking-wide min-w-0"
        >
          {metadataEntries.map((entry, index) => (
            <React.Fragment key={entry.fieldId}>
              {index > 0 ? " · " : null}
              <UnknownValue value={entry.value} />
            </React.Fragment>
          ))}
        </span>
      ) : subtitle !== "" ? (
        <span
          data-testid="song-card-metadata"
          className="truncate text-[11px] font-medium tracking-wide min-w-0"
        >
          {subtitle}
        </span>
      ) : null}
      {trimmedFilePath !== "" ? (
        <span
          data-testid="song-card-file-path"
          title={trimmedFilePath}
          className="truncate text-[11px] font-normal min-w-0"
        >
          {trimmedFilePath}
        </span>
      ) : null}
    </div>
  ) : null;
}
