import { describe, it, expect } from "vitest";
import { DRIVE_SUBSTRING_FALSE_POSITIVES, hasVideoExtension } from "./audioQuery";

describe("DRIVE_SUBSTRING_FALSE_POSITIVES", () => {
  it("covers the eight known collisions and nothing else", () => {
    expect(Object.keys(DRIVE_SUBSTRING_FALSE_POSITIVES).sort()).toEqual([
      ".3gp",
      ".avi",
      ".mov",
      ".mpeg",
      ".mpg",
      ".ts",
      ".vob",
      ".webm",
    ]);
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".avi"]).toEqual([".avif"]);
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".ts"]).toEqual([
      ".tsx",
      ".d.ts",
      ".ts.map",
      ".tsv",
    ]);
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".3gp"]).toEqual([".3gpp", ".3g2"]);
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".mpeg"]).toEqual([".mpeg4"]);
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".mov"]).toEqual([".movie"]);
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".vob"]).toEqual([".vobs"]);
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".webm"]).toEqual([".webmanifest"]);
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".mpg"]).toEqual([".mpga"]);
  });

  it("only names collisions of ENABLED extensions", () => {
    for (const ext of Object.keys(DRIVE_SUBSTRING_FALSE_POSITIVES)) {
      expect(hasVideoExtension(`Movie${ext}`), ext).toBe(true);
    }
  });

  it("never excludes the extension itself and never a bare token", () => {
    for (const [ext, suffixes] of Object.entries(
      DRIVE_SUBSTRING_FALSE_POSITIVES,
    )) {
      expect(suffixes.length, ext).toBeGreaterThan(0);
      for (const suffix of suffixes) {
        expect(suffix, ext).not.toBe(ext);
        // A dotted name — excluding a bare token would over-narrow.
        expect(suffix.startsWith("."), `${ext} -> ${suffix}`).toBe(true);
        // The safety property that matters: an exclusion must never be able to
        // drop a name that ends with the extension itself. That holds as soon
        // as the suffix is distinct from the extension (equal length is fine:
        // '.3g2' vs '.3gp' share no suffix, so '.3g2' cannot hide a '.3gp').
        expect(suffix.length, `${ext} -> ${suffix}`).toBeGreaterThanOrEqual(
          ext.length,
        );
        expect(
          `clip${ext}`.includes(suffix),
          `${ext} -> ${suffix} must not match clip${ext}`,
        ).toBe(false);
      }
    }
  });

  // '.3g2' is listed under '.3gp' but is NOT a substring superset of it: the
  // two only share '.3g'. The clause is therefore inert (it excludes nothing
  // that `name contains '.3gp'` would have matched) rather than wrong. Kept
  // because it is pre-existing behavior and harmless; removing it would be a
  // query change with no effect. Pinned here so a future reader does not
  // mistake it for a live collision.
  it("documents the inert '.3g2' exclusion rather than pretending it collides", () => {
    expect(DRIVE_SUBSTRING_FALSE_POSITIVES[".3gp"]).toContain(".3g2");
    expect("clip.3g2".includes(".3gp")).toBe(false);
    expect("clip.3gp".includes(".3g2")).toBe(false);
  });

  it("never lists a bare '.ts' exclusion (a real clip.ts must still match)", () => {
    for (const excluded of DRIVE_SUBSTRING_FALSE_POSITIVES[".ts"] ?? []) {
      expect(excluded).not.toBe(".ts");
    }
  });
});