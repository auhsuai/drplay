import { describe, it, expect } from "vitest";
import { DRIVE_SUBSTRING_FALSE_POSITIVES, buildNameOnlyClause } from "./audioQuery";
import { VIDEO_EXTENSIONS } from "./audioQuery.testUtils";

describe("buildNameOnlyClause (top-level video clause)", () => {
  it("emits the narrow '.ts' exclusion clause, never a bare 'not ... .ts'", () => {
    const clause = buildNameOnlyClause(".ts", DRIVE_SUBSTRING_FALSE_POSITIVES);
    expect(clause).toBe(
      "(name contains '.ts' and not name contains '.tsx' and not name contains '.d.ts' and not name contains '.ts.map' and not name contains '.tsv')",
    );
    expect(clause).not.toMatch(/not name contains '\.ts'\)/);
  });

  it("emits the '.avi' exclusion clause", () => {
    expect(buildNameOnlyClause(".avi", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "(name contains '.avi' and not name contains '.avif')",
    );
  });

  it("emits the remaining exclusion clauses", () => {
    expect(buildNameOnlyClause(".3gp", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "(name contains '.3gp' and not name contains '.3gpp' and not name contains '.3g2')",
    );
    expect(buildNameOnlyClause(".mpeg", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "(name contains '.mpeg' and not name contains '.mpeg4')",
    );
    expect(buildNameOnlyClause(".mov", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "(name contains '.mov' and not name contains '.movie')",
    );
    expect(buildNameOnlyClause(".vob", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "(name contains '.vob' and not name contains '.vobs')",
    );
    expect(buildNameOnlyClause(".webm", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "(name contains '.webm' and not name contains '.webmanifest')",
    );
    expect(buildNameOnlyClause(".mpg", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "(name contains '.mpg' and not name contains '.mpga')",
    );
  });

  it("leaves a collision-free extension as the plain name clause", () => {
    expect(buildNameOnlyClause(".mkv", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "name contains '.mkv'",
    );
    expect(buildNameOnlyClause(".mp4", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "name contains '.mp4'",
    );
    expect(buildNameOnlyClause(".flac", undefined)).toBe(
      "name contains '.flac'",
    );
  });

  it("emits an exclusion clause only for the table's extensions", () => {
    const hazardous = Object.keys(DRIVE_SUBSTRING_FALSE_POSITIVES);
    for (const ext of VIDEO_EXTENSIONS) {
      const clause = buildNameOnlyClause(ext, DRIVE_SUBSTRING_FALSE_POSITIVES);
      if (hazardous.includes(ext)) {
        expect(clause, ext).toContain("not name contains");
      } else {
        expect(clause, ext).toBe(`name contains '${ext}'`);
      }
    }
  });
});