import { captureError } from "../utils/errorLog";
import { getActiveAccountId } from "../utils/activeAccount";
import {
  readScopedValue,
  writeScopedValue,
} from "../utils/accountScopedStorage";

// Episode progress on the dashboard is a finite state machine with one state
// per episode number. Side effects (localStorage + subscribers) stay outside
// the pure transition function.

export const EPISODE_STATUS_KEY = "drplay_audio_editor_episode_status";
const LOG_SOURCE = "audioEditorEpisodeStatus";

export type EpisodeStatusState =
  "unopened" | "opened" | "edited" | "exported" | "edited_after_export";

export type EpisodeStatusEvent =
  "OPEN" | "EDIT" | "REVERT" | "EXPORT_CONFIRMED" | "ADJUST_VOLUME";

export type EpisodeVisualStatus =
  "unopened" | "opened" | "editing" | "exported";

export type EpisodeStatusMap = Record<string, EpisodeStatusState>;

const TRANSITIONS: Record<
  EpisodeStatusState,
  Record<EpisodeStatusEvent, EpisodeStatusState>
> = {
  unopened: {
    OPEN: "opened",
    EDIT: "unopened",
    REVERT: "unopened",
    EXPORT_CONFIRMED: "unopened",
    ADJUST_VOLUME: "unopened",
  },
  opened: {
    OPEN: "opened",
    EDIT: "edited",
    REVERT: "opened",
    EXPORT_CONFIRMED: "exported",
    ADJUST_VOLUME: "opened",
  },
  edited: {
    OPEN: "edited",
    EDIT: "edited",
    REVERT: "opened",
    EXPORT_CONFIRMED: "exported",
    ADJUST_VOLUME: "edited",
  },
  exported: {
    OPEN: "exported",
    EDIT: "edited_after_export",
    REVERT: "exported",
    EXPORT_CONFIRMED: "exported",
    ADJUST_VOLUME: "exported",
  },
  edited_after_export: {
    OPEN: "edited_after_export",
    EDIT: "edited_after_export",
    REVERT: "exported",
    EXPORT_CONFIRMED: "exported",
    ADJUST_VOLUME: "edited_after_export",
  },
};

export function transitionEpisodeStatus(
  state: EpisodeStatusState,
  event: EpisodeStatusEvent,
): EpisodeStatusState {
  const row = Reflect.get(TRANSITIONS, state) as
    Partial<Record<EpisodeStatusEvent, EpisodeStatusState>> | undefined;
  return row?.[event] ?? state;
}

export function episodeVisualStatus(
  state: EpisodeStatusState,
): EpisodeVisualStatus {
  switch (state) {
    case "unopened":
      return "unopened";
    case "opened":
      return "opened";
    case "edited":
    case "edited_after_export":
      return "editing";
    case "exported":
      return "exported";
  }
}

function isEpisodeStatusState(value: unknown): value is EpisodeStatusState {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(TRANSITIONS, value)
  );
}

function parseStatusMap(raw: string | null): EpisodeStatusMap {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    const out: EpisodeStatusMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isEpisodeStatusState(value)) out[key] = value;
    }
    return out;
  } catch (err) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `corrupt-status-store: ${err instanceof Error ? err.name : "unknown"}`,
    });
    return {};
  }
}

let cachedStatuses: EpisodeStatusMap | null = null;
let cachedAccountId: string | null = null;
const listeners = new Set<() => void>();

export function getEpisodeStatusSnapshot(): EpisodeStatusMap {
  const accountId = getActiveAccountId();
  if (cachedStatuses === null || cachedAccountId !== accountId) {
    cachedAccountId = accountId;
    cachedStatuses = parseStatusMap(
      readScopedValue(
        EPISODE_STATUS_KEY,
        accountId,
        "audio-editor-episode-status-read",
        LOG_SOURCE,
      ),
    );
  }
  return cachedStatuses;
}

export function getEpisodeStatus(episode: number | string): EpisodeStatusState {
  return getEpisodeStatusSnapshot()[String(episode)] ?? "unopened";
}

export function subscribeEpisodeStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dispatchEpisodeStatus(
  episode: number | null,
  event: EpisodeStatusEvent,
): void {
  if (episode === null) return;
  const key = String(episode);
  const current = getEpisodeStatus(key);
  const next = transitionEpisodeStatus(current, event);
  if (next === current) return;
  const updated = { ...getEpisodeStatusSnapshot(), [key]: next };
  cachedStatuses = updated;
  writeScopedValue(
    EPISODE_STATUS_KEY,
    JSON.stringify(updated),
    getActiveAccountId(),
    "audio-editor-episode-status-write",
    LOG_SOURCE,
  );
  for (const listener of [...listeners]) {
    listener();
  }
}

/** Test hook: forgets the cached snapshot so storage is read again. */
export function resetEpisodeStatusStoreForTests(): void {
  cachedStatuses = null;
  cachedAccountId = null;
  listeners.clear();
}
