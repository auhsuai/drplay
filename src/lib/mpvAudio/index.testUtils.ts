import type { Track } from "../../types";

export const PROXY_PORT = 51234;

export const PROXY_URL_PREFIX = "http://127.0.0.1:51234/stream/test-capability/";

export type TauriHandler = (event: { payload: unknown }) => void;

export const tauriListeners = new Map<string, TauriHandler[]>();

export function fireTauri(name: string, payload: unknown): void {
  for (const handler of tauriListeners.get(name) ?? []) handler({ payload });
}

export function fireProperty(name: string, data: unknown): void {
  fireTauri("mpv-property", { name, data });
}

export function fireMpvEvent(
  event: string,
  reason: string | null = null,
  error: string | null = null,
): void {
  fireTauri("mpv-event", { event, reason, error });
}

export const trackA: Track = {
  id: "A",
  title: "Track A",
  artist: "Artist",
  streamUrl: "/drive-stream/A",
};

export const trackB: Track = {
  id: "B",
  title: "Track B",
  artist: "Artist",
  streamUrl: "/drive-stream/B",
};
