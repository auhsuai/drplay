import { vi } from "vitest";
import type { Track } from "../../types";

vi.mock("../../db/kv", () => ({
  set: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

export const baseTrack: Track = {
  id: "t1",
  title: "Title",
  artist: "Artist",
  streamUrl: "https://stream.example/t1",
};

export const makeTrack = (id: string, extra: Partial<Track> = {}): Track => ({
  ...baseTrack,
  id,
  ...extra,
});

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
