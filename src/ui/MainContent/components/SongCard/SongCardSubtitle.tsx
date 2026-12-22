import React from "react";
import { useTranslation } from "react-i18next";
import type { DriveItem } from "../../../../types";
import type { ListColumnsConfig } from "../../../../utils/listColumnsConfig";
import type { SongCardMeta } from "../../hooks/useSongCardMetadata";
import { UnknownValue } from "../../../components/UnknownValue";
import { formatDuration } from "../../utils/formatDuration";
import { getListFieldValue } from "../listFieldRegistry";

// The subtitle row under the filename (folder label, or a file's
// "artist • duration"): one shared slot so the two branches cannot drift.
const SUBTITLE_ROW_CLASS =
  "flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400 mt-0.5 min-w-0";

interface SongCardSubtitleProps {
  item: DriveItem;
  meta: SongCardMeta;
  columnsConfig: ListColumnsConfig;
  filePath: string | undefined;
  needsLogin: boolean;
}

export function SongCardSubtitle({
  item,
  meta,
  columnsConfig,
  filePath,
  needsLogin,
}: SongCardSubtitleProps) {
  const { t } = useTranslation();
  // Subtitle for FILES: the artist next to the duration on one line. The
  // artist comes from the same source the play path uses (meta.artist, then
  // the listing's trackInfo.artist — see onPlay in handleCardActivate), so
  // the row and the player bar can never disagree; whitespace-only counts as
  // absent. A 0/estimated duration is UNKNOWN and is simply omitted instead
  // of rendering a fake "–". Both halves unknown → no subtitle line at all
  // (no gap, no placeholder).
  const artistText =
    item.sourceKind === "telegram"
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
  return item.isFolder ? (
    <div className={SUBTITLE_ROW_CLASS}>
      <span className="truncate">
        {needsLogin ? t("drive.needs_login") : t("drive.folders")}
      </span>
    </div>
  ) : metadataEntries.length > 0 ||
    subtitle !== "" ||
    trimmedFilePath !== "" ? (
    // One line: configured metadata fields joined by " · " when
    // any are chosen, else the existing "artist • duration" (or
    // whichever half is known), followed by the containing-folder
    // path on search file rows.
    <div data-testid="song-card-subtitle" className={SUBTITLE_ROW_CLASS}>
      {metadataEntries.length > 0 ? (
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
          className="truncate text-[11px] font-medium tracking-wide shrink-0"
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
