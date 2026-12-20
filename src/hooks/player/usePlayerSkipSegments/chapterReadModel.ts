import type { ChapterReadOutcome, ChapterReadTrack } from "./types";

export function chapterReadOutcome(
  status: "none" | "retryable" | "skipped",
): ChapterReadOutcome {
  // `none` is a normal answer and `retryable`/`skipped` are already silent
  // by design (the reader logs nothing for them either). Only the two that
  // never got an ANSWER are worth one more attempt.
  return status === "none" ? "settled" : "retry";
}

export function isChapterReadStale(args: {
  cancelled: boolean;
  currentTrackId: string | null | undefined;
  loadedTrackId: string | null | undefined;
  trackId: string;
}): boolean {
  return (
    args.cancelled ||
    args.currentTrackId !== args.trackId ||
    args.loadedTrackId !== args.trackId
  );
}

export function toChapterReadTrack(track: {
  id: string;
  title: string;
  originalName?: string | undefined;
  size?: number | undefined;
  modifiedTime?: string | undefined;
}): ChapterReadTrack {
  return {
    id: track.id,
    title: track.title,
    originalName: track.originalName,
    size: track.size,
    // Copied explicitly: this re-creates the track to narrow it, and a
    // spread-free copy is what silently dropped fields before. The version
    // fields are the ones that matter - the cache key is built from them.
    modifiedTime: track.modifiedTime,
  };
}
