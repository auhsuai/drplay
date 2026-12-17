import { useCallback, useState } from "react";
import type { EpisodeDriveFile } from "../../audioEditor/episodeScan";
import { useTrackMetadata } from "../../hooks/useTrackMetadata";
import { captureError } from "../../utils/errorLog";
import type { CachedMetadata } from "../../utils/metadata";
import { V_PLACEHOLDER } from "../../utils/metadata/constants";
import type { MetadataOutcome } from "../../utils/metadata/types";
import { formatEpisodeDuration } from "./durationFormat";

export type EpisodeDurationErrorReason = "error" | "no_duration";

export type EpisodeDurationState =
  | { status: "loading"; duration: null; reason: null }
  | { status: "ready"; duration: number; reason: null }
  | { status: "error"; duration: null; reason: EpisodeDurationErrorReason };

type ResolvedDurationState = Exclude<
  EpisodeDurationState,
  { status: "loading" }
>;

const EPISODE_DURATION_MODULE = "AudioEditorDashboard";
const EPISODE_DURATION_DEBOUNCE_MS = 120;
const LOADING_STATE: EpisodeDurationState = {
  status: "loading",
  duration: null,
  reason: null,
};

// Terminal outcomes that never carry a trustworthy duration.
const ERROR_OUTCOMES: ReadonlySet<MetadataOutcome> = new Set([
  "parse_error",
  "unsupported",
  "transient_failure",
  "circuit_open",
  "disabled",
]);

// Module-level cache keyed by file id + md5 so scrolling/remounting rows never
// refetch the same file, while a re-uploaded file (new md5) refetches.
const durationCache = new Map<string, ResolvedDurationState>();

function cacheKey(file: EpisodeDriveFile): string {
  return `${file.id}|${file.md5}`;
}

export function clearEpisodeDurationCache(): void {
  durationCache.clear();
}

function evaluateMetadata(
  metadata: CachedMetadata,
): ResolvedDurationState | null {
  if (metadata.outcome === "cancelled") return null;
  const isPlaceholder =
    typeof metadata.v === "number" && metadata.v >= V_PLACEHOLDER;
  const badOutcome =
    metadata.outcome !== undefined && ERROR_OUTCOMES.has(metadata.outcome);
  if (isPlaceholder || badOutcome) {
    return { status: "error", duration: null, reason: "error" };
  }
  if (
    metadata.durationEstimated ||
    !Number.isFinite(metadata.duration) ||
    metadata.duration <= 0 ||
    formatEpisodeDuration(metadata.duration) === null
  ) {
    return { status: "error", duration: null, reason: "no_duration" };
  }
  return { status: "ready", duration: metadata.duration, reason: null };
}

export function useEpisodeDuration({
  file,
  token,
}: {
  file: EpisodeDriveFile | null | undefined;
  token?: string | null | undefined;
}): EpisodeDurationState {
  const key = file ? cacheKey(file) : null;
  const [, setVersion] = useState(0);

  const cached = key ? durationCache.get(key) : undefined;
  const hasCached = cached !== undefined;
  const state: EpisodeDurationState = cached ?? LOADING_STATE;

  const onMetadata = useCallback(
    (metadata: CachedMetadata) => {
      if (!key) return;
      const evaluated = evaluateMetadata(metadata);
      if (!evaluated) return;
      durationCache.set(key, evaluated);
      setVersion((version) => version + 1);
    },
    [key, setVersion],
  );

  const fileId = file?.id;
  const onError = useCallback(
    (error: unknown) => {
      if (!key) return;
      const evaluated: ResolvedDurationState = {
        status: "error",
        duration: null,
        reason: "error",
      };
      durationCache.set(key, evaluated);
      setVersion((version) => version + 1);
      void captureError({
        level: "warn",
        source: EPISODE_DURATION_MODULE,
        message: `episode-duration-load-failed (fileId=${fileId ?? "unknown"}): ${error instanceof Error ? error.message : String(error)}`,
      });
    },
    [key, fileId, setVersion],
  );

  useTrackMetadata({
    fileId: file?.id ?? null,
    token,
    size: file?.sizeBytes,
    originalName: file?.name,
    enabled: Boolean(file && token && key && !hasCached),
    debounceMs: EPISODE_DURATION_DEBOUNCE_MS,
    priority: "viewport",
    onMetadata,
    onError,
  });

  return state;
}
