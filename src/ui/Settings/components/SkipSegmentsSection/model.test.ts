import type { TFunction } from "i18next";
import i18next from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import en from "../../../../locales/en/translation.json";
import type { FolderScanSummary } from "../../../../utils/chapters/folderScan";
import {
  actionLabel,
  categoryActionAriaLabel,
  categoryActionTestId,
  categoryLabel,
  categoryNameTestId,
  categoryTestId,
  failureText,
  isSkipAction,
  progressPercent,
  summaryText,
} from "./model";

function summary(
  overrides: Partial<FolderScanSummary> = {},
): FolderScanSummary {
  return {
    total: 0,
    reused: 0,
    fetched: 0,
    changed: 0,
    removed: 0,
    failed: 0,
    processed: 0,
    removedIds: [],
    cancelled: false,
    listFailed: false,
    outcomes: [],
    ...overrides,
  };
}

const t = ((key: string, options?: { count?: number }) =>
  options?.count === undefined
    ? key
    : `${key}:${String(options.count)}`) as unknown as TFunction;

beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
});

describe("SkipSegmentsSection model", () => {
  it("builds per-category test ids", () => {
    expect(categoryTestId("intro")).toBe("skip-segments-category-intro");
    expect(categoryActionTestId("intro")).toBe(
      "skip-segments-category-action-intro",
    );
    expect(categoryNameTestId("intro")).toBe(
      "skip-segments-category-name-intro",
    );
  });

  it("joins category and action names into an aria label", () => {
    expect(categoryActionAriaLabel("Intro", "Auto skip")).toBe(
      "Intro: Auto skip",
    );
  });

  it("narrows skip actions and rejects unknown values", () => {
    expect(isSkipAction("auto")).toBe(true);
    expect(isSkipAction("off")).toBe(true);
    expect(isSkipAction("skip")).toBe(false);
  });

  it("resolves shipped category and action labels", () => {
    expect(categoryLabel("intro")).toBe(en.skip_segments.category.intro);
    expect(actionLabel("auto")).toBe(en.skip_segments.action.auto);
  });

  it.each([
    [{ done: 0, total: 0 }, 0],
    [{ done: 4, total: 0 }, 0],
    [{ done: 1, total: 4 }, 25],
    [{ done: 2, total: 3 }, 67],
    [{ done: 5, total: 5 }, 100],
    [{ done: 6, total: 5 }, 100],
    [{ done: -1, total: 5 }, 0],
  ])("clamps progress %o to %d", (progress, expected) => {
    expect(progressPercent(progress)).toBe(expected);
  });

  it("reports list failures before any counts", () => {
    expect(summaryText(t, summary({ listFailed: true, reused: 3 }))).toBe(
      "skip_segments.chapter_scan.list_failed",
    );
  });

  it("reports an empty result when there is nothing to count", () => {
    expect(summaryText(t, summary())).toBe(
      "skip_segments.chapter_scan.result_empty",
    );
  });

  it("includes only non-zero counts and the cancelled marker", () => {
    expect(
      summaryText(
        t,
        summary({
          reused: 2,
          fetched: 1,
          changed: 3,
          removed: 4,
          failed: 5,
          cancelled: true,
        }),
      ),
    ).toBe(
      [
        "skip_segments.chapter_scan.result_reused:2",
        "skip_segments.chapter_scan.result_fetched:1",
        "skip_segments.chapter_scan.result_changed:3",
        "skip_segments.chapter_scan.result_removed:4",
        "skip_segments.chapter_scan.result_failed:5",
        "skip_segments.chapter_scan.cancelled",
      ].join(" · "),
    );
  });

  it("maps scan failure reasons to their copy", () => {
    expect(failureText(t, "no-account")).toBe(
      "skip_segments.chapter_scan.error_no_account",
    );
    expect(failureText(t, "no-token")).toBe(
      "skip_segments.chapter_scan.error_no_token",
    );
    expect(failureText(t, "unknown")).toBe(
      "skip_segments.chapter_scan.error_unknown",
    );
  });
});
