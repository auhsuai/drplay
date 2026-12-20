import { Circle, CircleCheck, CircleX, Droplets } from "lucide-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  ACCENT_CARD_TINT,
  ACCENT_CARD_TINT_HOVER,
} from "../../MainContent/hooks/useHighlightFlash";
import { AUDIO_EDITOR_COLORS } from "../../../audioEditor/theme";
import {
  isSelectableEpisode,
  type EpisodeDriveFile,
  type EpisodeEntry,
  type EpisodeIssue,
} from "../../../audioEditor/episodeScan";
import {
  episodeVisualStatus,
  type EpisodeStatusState,
  type EpisodeVisualStatus,
} from "../../../audioEditor/episodeStatus";
import { formatEpisodeDuration } from "../durationFormat";
import {
  useEpisodeDuration,
  type EpisodeDurationState,
} from "../useEpisodeDuration";
import { EPISODE_GRID_CLASS } from "./constants";
import type { AudioEditorDashboardProps, DashboardEpisodeRow } from "./types";

type EpisodeSide = "source" | "dub";

function episodeIssueLabel(
  issue: EpisodeEntry["issues"][number],
  t: TFunction,
): string {
  switch (issue) {
    case "missingSource":
      return t("audio_editor_dashboard.issue.missing_source");
    case "missingDub":
      return t("audio_editor_dashboard.issue.missing_dub");
    case "duplicateSource":
      return t("audio_editor_dashboard.issue.duplicate_source");
    case "duplicateDub":
      return t("audio_editor_dashboard.issue.duplicate_dub");
  }
}

function sideIssueLabel(
  entry: EpisodeEntry | null,
  side: EpisodeSide,
  t: TFunction,
): string {
  const duplicate: EpisodeIssue =
    side === "source" ? "duplicateSource" : "duplicateDub";
  const missing: EpisodeIssue =
    side === "source" ? "missingSource" : "missingDub";
  if (entry?.issues.includes(duplicate)) {
    return episodeIssueLabel(duplicate, t);
  }
  return episodeIssueLabel(missing, t);
}

const EPISODE_STATUS_PRESENTATION: Record<
  EpisodeVisualStatus,
  { label: string; className: string; Icon: typeof Circle }
> = {
  unopened: { label: "Unopened", className: "text-red-400", Icon: CircleX },
  opened: { label: "Opened", className: "text-amber-400", Icon: Circle },
  editing: { label: "Edited", className: "text-sky-400", Icon: Droplets },
  exported: {
    label: "Exported",
    className: "text-emerald-400",
    Icon: CircleCheck,
  },
};

function EpisodeStatusIcon({
  episode,
  status,
}: {
  episode: number;
  status: EpisodeStatusState;
}) {
  const visual = episodeVisualStatus(status);
  const { label, className, Icon } = EPISODE_STATUS_PRESENTATION[visual];
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-testid={`episode-status-${String(episode)}`}
      data-status={visual}
      className={`inline-flex items-center shrink-0 ${className}`}
    >
      <Icon className="w-4 h-4" aria-hidden="true" />
    </span>
  );
}

export function EpisodeRow({
  row,
  status,
  isSelected,
  token,
  isLast,
  onOpenEpisode,
}: {
  row: DashboardEpisodeRow;
  status: EpisodeStatusState;
  isSelected: boolean;
  token?: string | null | undefined;
  isLast: boolean;
  onOpenEpisode: AudioEditorDashboardProps["onOpenEpisode"];
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  const entry = row.entry;
  const selectable =
    entry !== null && isSelectableEpisode(entry) && onOpenEpisode !== undefined;
  const rowTint = isSelected
    ? `${ACCENT_CARD_TINT} ${ACCENT_CARD_TINT_HOVER}`
    : selectable
      ? "hover:bg-white/5"
      : "";
  return (
    <button
      type="button"
      data-testid={`episode-row-${String(row.episode)}`}
      data-selected={isSelected ? "true" : "false"}
      aria-current={isSelected ? "true" : undefined}
      disabled={!selectable}
      aria-label={entry ? `Open episode ${String(row.episode)}` : undefined}
      onClick={() => {
        if (entry && entry.source && entry.dub) {
          onOpenEpisode?.(entry, { source: entry.source, dub: entry.dub });
        }
      }}
      className={`w-full h-full text-left ${EPISODE_GRID_CLASS} items-center px-4 text-sm transition-colors ${
        isLast ? "" : "border-b"
      } ${selectable ? "cursor-pointer" : "cursor-default"} ${rowTint}`}
      style={{ borderColor: colors.border }}
    >
      <span className="flex flex-col min-w-0 justify-center">
        <span className="flex items-center gap-1.5 min-w-0">
          <EpisodeStatusIcon episode={row.episode} status={status} />
          <span
            className="text-sm font-medium leading-tight truncate"
            style={{ color: colors.textPrimary }}
          >
            {row.episode}
          </span>
        </span>
        <span
          className="text-xs truncate leading-tight"
          title={row.output}
          style={{ color: colors.textSecondary }}
        >
          {row.output}
        </span>
      </span>
      {row.sample ? (
        <>
          <SampleCell
            episode={row.episode}
            side="source"
            available={row.sample.hasSource}
          />
          <SampleCell
            episode={row.episode}
            side="dub"
            available={row.sample.hasDub}
          />
        </>
      ) : (
        <>
          {entry?.source ? (
            <EpisodeFileCell
              episode={row.episode}
              side="source"
              file={entry.source}
              token={token}
            />
          ) : (
            <MissingCell
              episode={row.episode}
              side="source"
              label={sideIssueLabel(entry, "source", t)}
            />
          )}
          {entry?.dub ? (
            <EpisodeFileCell
              episode={row.episode}
              side="dub"
              file={entry.dub}
              token={token}
            />
          ) : (
            <MissingCell
              episode={row.episode}
              side="dub"
              label={sideIssueLabel(entry, "dub", t)}
            />
          )}
        </>
      )}
    </button>
  );
}

function EpisodeFileCell({
  episode,
  side,
  file,
  token,
}: {
  episode: number;
  side: EpisodeSide;
  file: EpisodeDriveFile;
  token?: string | null | undefined;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const duration = useEpisodeDuration({ file, token });
  return (
    <span
      data-testid={`episode-${side}-${String(episode)}`}
      data-state={duration.status}
      className="flex items-center gap-2 min-w-0"
    >
      <span
        className="flex-1 truncate text-sm"
        title={file.name}
        style={{ color: colors.textPrimary }}
      >
        {file.name}
      </span>
      <EpisodeDurationCell episode={episode} side={side} state={duration} />
    </span>
  );
}

function EpisodeDurationCell({
  episode,
  side,
  state,
}: {
  episode: number;
  side: EpisodeSide;
  state: EpisodeDurationState;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  const testId = `episode-duration-${side}-${String(episode)}`;
  const cellClass = "w-[84px] shrink-0 text-right text-xs whitespace-nowrap";
  if (state.status === "loading") {
    return (
      <span
        data-testid={testId}
        data-state="loading"
        aria-label={t("audio_editor_dashboard.duration_loading")}
        title={t("audio_editor_dashboard.duration_loading_title")}
        className={`${cellClass} animate-pulse`}
        style={{ color: colors.textSecondary }}
      >
        …
      </span>
    );
  }
  if (state.status === "error") {
    const noDuration = state.reason === "no_duration";
    const label = noDuration
      ? t("audio_editor_dashboard.duration_unavailable")
      : t("audio_editor_dashboard.duration_error");
    const title = noDuration
      ? t("audio_editor_dashboard.duration_unavailable_title")
      : t("audio_editor_dashboard.duration_error_title");
    return (
      <span
        data-testid={testId}
        data-state="error"
        title={title}
        aria-label={title}
        className={`${cellClass} font-medium ${
          noDuration ? "text-amber-400" : "text-red-400"
        }`}
      >
        {label}
      </span>
    );
  }
  const formatted = formatEpisodeDuration(state.duration);
  if (formatted === null) {
    const title = t("audio_editor_dashboard.duration_unavailable_title");
    return (
      <span
        data-testid={testId}
        data-state="error"
        title={title}
        aria-label={title}
        className={`${cellClass} font-medium text-amber-400`}
      >
        {t("audio_editor_dashboard.duration_unavailable")}
      </span>
    );
  }
  return (
    <span
      data-testid={testId}
      data-state="ready"
      title={formatted}
      className={`${cellClass} font-medium tabular-nums`}
      style={{ color: colors.textSecondary }}
    >
      {formatted}
    </span>
  );
}

function MissingCell({
  episode,
  side,
  label,
}: {
  episode: number;
  side: EpisodeSide;
  label: string;
}) {
  return (
    <span
      data-testid={`episode-${side}-${String(episode)}`}
      data-state="missing"
      className="text-xs font-medium text-amber-400 truncate"
      title={label}
    >
      {label}
    </span>
  );
}

function SampleCell({
  episode,
  side,
  available,
}: {
  episode: number;
  side: EpisodeSide;
  available: boolean;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  if (!available) {
    return (
      <MissingCell
        episode={episode}
        side={side}
        label={
          side === "source"
            ? t("audio_editor_dashboard.issue.missing_source")
            : t("audio_editor_dashboard.issue.missing_dub")
        }
      />
    );
  }
  return (
    <span
      data-testid={`episode-${side}-${String(episode)}`}
      data-state="sample"
      className="text-xs"
      style={{ color: colors.textSecondary }}
    >
      Sample
    </span>
  );
}
