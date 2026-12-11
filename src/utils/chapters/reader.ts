/**
 * Reading a track's EMBEDDED chapter list over the stream proxy, and turning it
 * into the classified, locale-chosen list the player surfaces consume.
 *
 * ## Why this module reads instead of the Rust side classifying
 *
 * The Rust command (`read_chapters`, `src-tauri/src/chapters/mod.rs`) returns
 * the chapter LIST plus every title variant; classification is a pure frontend
 * concern (`./classify`) because the folder scan reaches the same verdicts with
 * no player and no proxy. The language choice (which variant to show) is
 * likewise a frontend concern: only the frontend knows the app's UI language.
 *
 * ## Why the proxy port, not a disk path or a token
 *
 * The player streams every file through the app's own localhost proxy, so a
 * chapter read must hit the SAME URL the player is using — same file id, same
 * port, same auth handling on the Rust side. A disk read would only work for
 * downloaded files and would describe a different copy of the file than the one
 * playing. The port therefore comes from the ENGINE's own accessor
 * (`AudioController.getProxyPort`), which is the same `ensureProxyPort` the
 * player's `loadfile` uses; a second port accessor would be a second thing to
 * keep alive, cleared and re-created.
 *
 * ## Why every failure is silent
 *
 * Chapters are decoration on top of playback. A file with no chapters, a
 * container this reader does not understand, a token that expired — none of
 * those may cost the user a single byte of audio or a single dialog. So the read
 * returns a typed result and never throws, and the caller decides what (if
 * anything) is worth logging.
 */

import { invoke } from "@tauri-apps/api/core";
import { AudioController } from "../../lib/AudioController";
import { captureError } from "../errorLog";
import { readCachedChapters, writeCachedChapters } from "./cache";
import { classifyChapter } from "./classify";
import { filterChapterDtos, usableTitleVariants } from "./dto";
import { pickChapterTitle } from "./pickTitle";
import type { ChapterDto, ClassifiedChapter } from "./types";

const SOURCE = "chapters/reader";

/** The Tauri command name; one place, so a rename is a one-line change. */
export const READ_CHAPTERS_COMMAND = "read_chapters";

/**
 * The stable error slugs `read_chapters` can reject with, copied from
 * `ChapterError::code()` in `src-tauri/src/chapters/mod.rs`.
 *
 * Declared as a union rather than compared as free strings so a typo in a
 * branch below is a compile error instead of a silently dead condition. Adding
 * a variant on the Rust side widens this list; `isFileVerdict` then needs a
 * decision for it, which is the intent.
 */
export type ChapterErrorCode =
  | "no_chapters"
  | "unsupported_container"
  | "not_matroska"
  | "not_mp4"
  | "missing_element"
  | "malformed"
  | "oversized_value"
  | "unauthorized"
  | "http_status"
  | "network"
  | "timeout"
  | "short_read"
  | "mp4_quicktime_chapters";

/**
 * Outcomes of one read, in the terms the cache and the caller act on.
 *
 * - `chapters`  — a real list (possibly of unclassified-only chapters).
 * - `none`      — a verdict about the FILE: it carries no chapters, or its
 *                 container is not one this reader understands. Cacheable
 *                 against this file version; never retried.
 * - `retryable` — a transient failure (network/token). NOT cacheable: the next
 *                 play may well succeed.
 * - `skipped`   — we never got as far as asking (no proxy port yet). Kept
 *                 distinct from `retryable` so a test can tell "the engine was
 *                 not ready" from "Drive refused us", and so this read adds no
 *                 second log line about a failure the engine already reported.
 */
export type ChapterReadResult =
  | { status: "chapters"; chapters: ClassifiedChapter[] }
  | { status: "none"; reason: ChapterErrorCode }
  | { status: "retryable"; reason: ChapterErrorCode | "unknown-error" }
  | { status: "skipped"; reason: "no-port" };

/**
 * Container hint from the file's extension, passed to the Rust reader so it can
 * size its first probe for the right parser instead of sniffing.
 *
 * Derived from `originalName` (the Drive filename) with `title` as the fallback,
 * because that is the order the rest of the app resolves a media kind from
 * (`classifyMediaKind(track.originalName ?? track.title)`). The extension only
 * ever HINTS: the Rust side falls back to sniffing the magic bytes, so a wrong
 * or missing extension costs one extra range read, never a wrong answer.
 */
export function containerHintFromName(
  originalName: string | undefined,
  title: string | undefined,
): string | undefined {
  const name = originalName ?? title;
  if (name === undefined || name === "") return undefined;
  const dot = name.lastIndexOf(".");
  // `dot <= 0` covers both "no extension" and a dotfile (`.mkv` is a name, not
  // "the extension mkv"); `dot === length - 1` covers a trailing dot.
  if (dot <= 0 || dot === name.length - 1) return undefined;
  return name.slice(dot + 1).toLowerCase();
}

/**
 * The track's extension hint, or `undefined` when the name carries none.
 *
 * Separate from the raw helper so the call site reads as intent ("what hint
 * should I send?") instead of repeating the `??` chain — the chain itself is
 * the thing that must not drift from `classifyMediaKind`'s.
 */
export function containerHintForTrack(track: {
  originalName?: string | undefined;
  title?: string | undefined;
}): string | undefined {
  return containerHintFromName(track.originalName, track.title);
}

/**
 * Classify a DTO list for `locale`, choosing each chapter's display title.
 *
 * Exported and pure so the cache tests and the folder scan can classify without
 * a Tauri bridge, and so the "which title does the user see" decision has ONE
 * implementation (`pickChapterTitle`) rather than one per surface.
 *
 * Order is preserved: chapters are positional, and the rail, the tooltip and the
 * "which chapter contains this instant" lookup all rely on the container's own
 * order.
 */
export function classifyChapterDtos(
  dtos: readonly ChapterDto[],
  locale: string,
): ClassifiedChapter[] {
  const chapters: ClassifiedChapter[] = [];
  for (const dto of dtos) {
    // `usableTitleVariants` reads the field defensively: an absent or malformed
    // list means "no variants", so the choice falls back to the primary title
    // instead of throwing inside this mapper.
    const title = pickChapterTitle(usableTitleVariants(dto), locale, dto.title);
    const classification = classifyChapter({
      // Classification reads the title the USER will read: an English display
      // title must not classify as a Japanese-only match, and vice versa.
      title,
      start: dto.start,
      end: dto.end,
      duration: dto.duration,
    });
    chapters.push({
      title,
      start: dto.start,
      end: dto.end,
      duration: dto.duration,
      kind: classification.kind,
      score: classification.score,
      reason: classification.reason,
    });
  }
  return chapters;
}

/**
 * Whether the error slug is a verdict about the FILE (cache as "none") rather
 * than a transient failure (retry on the next play).
 *
 * Mirrors `ChapterError::is_retryable` on the Rust side, inverted: everything
 * that is NOT a verdict about the file is treated as transient. That direction
 * is deliberate — a misclassified transient error costs one extra read later,
 * whereas caching it as "this file has no chapters" would hide real chapters
 * until the file was re-encoded.
 *
 * `Mp4QuickTimeChapters` IS a verdict: the MP4 stores chapters in a text track
 * this reader does not decode, and asking again returns the same answer.
 */
export function isFileVerdict(code: string): boolean {
  switch (code) {
    case "no_chapters":
    case "unsupported_container":
    case "not_matroska":
    case "not_mp4":
    case "missing_element":
    case "malformed":
    case "oversized_value":
    case "mp4_quicktime_chapters":
      return true;
    case "unauthorized":
    case "http_status":
    case "network":
    case "timeout":
    case "short_read":
      return false;
    default:
      // A slug from a newer Rust build: NOT a verdict, so it is retried rather
      // than permanently cached as "no chapters".
      return false;
  }
}

/**
 * The raw read: proxy port → `read_chapters` → DTOs. NEVER throws.
 *
 * Separated from `loadChaptersForTrack` so the cache layer can wrap exactly the
 * network part: what is cached is what the network bought, and the classifier
 * (pure, microseconds, versioned by the app build) runs on every hit instead of
 * being frozen into the row.
 *
 * `trackDuration` is the length the PLAYER is using for its own rail. Handing it
 * to the command is what lets the Rust reader skip the file's `Info` element —
 * two Drive round trips for a number we already have. Passing `undefined` is
 * legal and simply defers to the file's own metadata.
 */
export async function fetchChapterDtos(input: {
  trackId: string;
  fileSize: number;
  containerHint: string | undefined;
  trackDuration: number | undefined;
}): Promise<
  | { status: "chapters"; dtos: ChapterDto[] }
  | { status: "none"; reason: ChapterErrorCode }
  | { status: "retryable"; reason: ChapterErrorCode | "unknown-error" }
  | { status: "skipped"; reason: "no-port" }
> {
  let port: number;
  try {
    port = await AudioController.getInstance().getProxyPort();
  } catch (err: unknown) {
    // A port failure belongs to the engine, which already logged it: this read
    // is decoration, so it reports "never asked" and adds nothing.
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `port-failed: ${err instanceof Error ? err.name : "unknown"}`,
    });
    return { status: "skipped", reason: "no-port" };
  }

  // The URL is `/stream/{capability}/{fileId}`; a capability that cannot be
  // resolved is the same "never asked" case as a missing port (same proxy
  // start, same decoration-only consequence) — no new status is introduced.
  let capability: string;
  try {
    capability = await AudioController.getInstance().getProxyCapability();
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `capability-failed: ${err instanceof Error ? err.name : "unknown"}`,
    });
    return { status: "skipped", reason: "no-port" };
  }

  try {
    const dtos = await invoke<ChapterDto[]>(READ_CHAPTERS_COMMAND, {
      // camelCase keys: Tauri v2 maps them onto the command's snake_case
      // parameters (`track_id`, `port`, `capability`, `file_size`,
      // `container_hint`, `track_duration`), the same convention
      // `start_file_download`'s `downloadId` uses. `capability` is the random
      // path segment the started proxy requires (see `getProxyCapability`);
      // without it the Rust proxy answers 404.
      trackId: input.trackId,
      port,
      capability,
      fileSize: input.fileSize,
      containerHint: input.containerHint ?? null,
      // `null`, not `undefined`: Tauri maps `Option<f64>` from an explicit null
      // and an omitted key is ambiguous across versions. Null means "the caller
      // has no usable duration", which the Rust side sends to the file's Info.
      trackDuration:
        input.trackDuration !== undefined &&
        Number.isFinite(input.trackDuration)
          ? input.trackDuration
          : null,
    });
    return { status: "chapters", dtos: filterChapterDtos(dtos) };
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code !== "unknown-error" && isFileVerdict(code)) {
      return { status: "none", reason: code };
    }
    return { status: "retryable", reason: code };
  }
}

/**
 * One chapter read for the player, cache first.
 *
 * `cachedAt` is injected instead of read from a clock so the cache layer stays
 * testable without fake timers, exactly like the rest of the skip/chapter code.
 *
 * This is what the player hook calls as soon as the proxy port exists for a
 * load. It NEVER rejects.
 *
 * `trackDuration` is the player's own track length (its `duration` property),
 * forwarded to the Rust reader so it does not spend two Drive round trips
 * reading the file's `Info` for a value the caller already has. Note it is NOT
 * part of the cache key: the cache stores the raw DTOs and a duration change is
 * not a re-encode. A chapter whose `end` came from a duration that has since
 * grown is simply clamped by the player's own rail on the next resolution — the
 * values cannot disagree because the player's duration wins there too.
 *
 * ## `fileSize` and `modifiedTime` are the FILE VERSION, and both are expected
 *
 * They are the two version components of the cache key, and the key is the
 * whole invalidation story (see `./cache`). A player load now carries both:
 * `Track.modifiedTime` is populated from the Drive row the listing/search
 * already fetched, so the player path keys on the same version the folder scan
 * does and a re-encode that keeps the byte count still MISSES.
 *
 * `undefined` is still legal for either one — an older persisted `Track`, a
 * caller whose listing did not ask Drive for the value, any non-Drive source —
 * and is NOT an error: the cache collapses it onto its single "unknown"
 * component rather than refusing to cache the file. That fallback is the
 * degraded case now, not the player's normal one.
 */
export async function loadChaptersForTrack(input: {
  trackId: string;
  fileSize: number | undefined;
  modifiedTime: string | undefined;
  containerHint: string | undefined;
  /** UI language used to choose between the container's title variants. */
  locale: string;
  /** Length the player is using, in seconds; `undefined` = not known yet. */
  trackDuration?: number | undefined;
  cachedAt: number;
}): Promise<ChapterReadResult> {
  const cached = await readCachedChapters({
    trackId: input.trackId,
    fileSize: input.fileSize,
    modifiedTime: input.modifiedTime,
  });
  if (cached !== null) {
    if (cached.status === "none")
      return { status: "none", reason: "no_chapters" };
    return {
      status: "chapters",
      chapters: classifyChapterDtos(cached.chapters, input.locale),
    };
  }

  const read = await fetchChapterDtos({
    trackId: input.trackId,
    fileSize: input.fileSize ?? 0,
    containerHint: input.containerHint,
    trackDuration: input.trackDuration,
  });

  if (read.status === "chapters") {
    // Cache before classifying so a classifier change never needs a migration.
    await writeCachedChapters(
      {
        trackId: input.trackId,
        fileSize: input.fileSize,
        modifiedTime: input.modifiedTime,
      },
      { status: "chapters", chapters: read.dtos },
      input.cachedAt,
    );
    return {
      status: "chapters",
      chapters: classifyChapterDtos(read.dtos, input.locale),
    };
  }

  if (read.status === "none") {
    // The negative answer, cached forever for this file version: a file with no
    // chapters must never be asked twice.
    await writeCachedChapters(
      {
        trackId: input.trackId,
        fileSize: input.fileSize,
        modifiedTime: input.modifiedTime,
      },
      { status: "none" },
      input.cachedAt,
    );
  }

  return read;
}

/**
 * The slug out of a rejected invoke.
 *
 * Tauri's JS bridge rejects with whatever `Err(...)` serialised to, which for
 * these commands is a bare string. Anything else (a thrown JS error, a malformed
 * payload) is reported as `unknown-error` rather than coerced: `String(err)` on
 * an Error instance produces `"Error: ..."`, which no branch on either side
 * would ever match, and a caller receiving it as a "slug" would silently treat
 * every crash as retryable-with-a-nonsense-reason.
 */
function errorCodeOf(err: unknown): ChapterErrorCode | "unknown-error" {
  if (typeof err === "string" && err !== "") {
    return err as ChapterErrorCode;
  }
  return "unknown-error";
}
