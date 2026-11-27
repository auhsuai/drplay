/**
 * Runtime validation of the chapter DTOs, at the two places untrusted data
 * enters the feature: the Tauri reply, and a cache row written by an older
 * build.
 *
 * WHY this is not just a TypeScript interface: `invoke<ChapterDto[]>` is an
 * ASSERTION, not a check — the bridge hands back whatever Rust serialised, and a
 * cache row is only as trustworthy as the build that wrote it. A `NaN` start
 * would paint a band at an impossible position and break the tooltip's
 * arithmetic; an absent `titles` array would throw inside the mapper, which is
 * the one place in the read path that must not be able to throw. So the shape is
 * checked once, here, and both callers share the result.
 *
 * Pure: no I/O, no React, no clock.
 */

import type { ChapterDto, ChapterTitleVariant } from "./types";

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** One language variant: a string title and a string-or-null language tag. */
export function isChapterTitleVariant(
  value: unknown,
): value is ChapterTitleVariant {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate["title"] !== "string") return false;
  const language = candidate["language"];
  return language === null || typeof language === "string";
}

/**
 * One chapter. `titles` must be present as an ARRAY, but its members are
 * filtered rather than required: a single malformed variant should cost that
 * variant, not the whole chapter (which still has a usable primary `title`).
 */
export function isChapterDto(value: unknown): value is ChapterDto {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate["title"] !== "string") return false;
  if (!isFiniteNumber(candidate["start"])) return false;
  if (!isFiniteNumber(candidate["end"])) return false;
  if (!isFiniteNumber(candidate["duration"])) return false;
  return Array.isArray(candidate["titles"]);
}

/**
 * Drop everything unusable from a DTO list.
 *
 * Order and identity are preserved for the survivors: chapters are positional,
 * and the rail, the tooltip and the "which chapter is at this instant" lookup all
 * depend on the container's own order.
 */
export function filterChapterDtos(values: readonly unknown[]): ChapterDto[] {
  return values.filter(isChapterDto);
}

/**
 * The usable language variants of one chapter.
 *
 * Reads the field as `unknown` rather than trusting the type: the DTO may come
 * from a cache row written before this field existed, and an absent or
 * non-array value means "no variants" so the caller falls back to the primary
 * `title` instead of throwing.
 */
export function usableTitleVariants(
  dto: ChapterDto,
): readonly ChapterTitleVariant[] {
  const titles: unknown = dto.titles;
  if (!Array.isArray(titles)) return [];
  return titles.filter(isChapterTitleVariant);
}
