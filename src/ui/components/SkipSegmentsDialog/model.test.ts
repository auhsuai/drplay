import i18next from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import en from "../../../locales/en/translation.json";
import {
  categoryLabel,
  isSaveFailureReason,
  isSkipCategory,
} from "./model";

beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
});

describe("SkipSegmentsDialog model", () => {
  it.each([
    "non-finite",
    "negative-start",
    "end-not-after-start",
    "too-short",
    "overlap",
    "beyond-duration",
    "no-account",
    "persistence",
  ])("recognizes save failure reason %s", (reason) => {
    expect(isSaveFailureReason(reason)).toBe(true);
  });

  it("rejects unknown save failure reasons", () => {
    expect(isSaveFailureReason("unknown")).toBe(false);
    expect(isSaveFailureReason("")).toBe(false);
  });

  it("resolves shipped category labels", () => {
    expect(categoryLabel("intro")).toBe(en.skip_segments.category.intro);
    expect(categoryLabel("preview")).toBe(en.skip_segments.category.preview);
  });

  it("narrows skip categories and rejects unknown values", () => {
    expect(isSkipCategory("intro")).toBe(true);
    expect(isSkipCategory("sponsor")).toBe(true);
    expect(isSkipCategory("chapter")).toBe(false);
  });
});
