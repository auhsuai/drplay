import { describe, expect, it } from "vitest";
import {
  analyzeSearchQuery,
  filterLanguageFromI18n,
  hasStructuredFilterConditions,
  toFilterLanguage,
} from "./filterQuery";

describe("filterQuery", () => {
  it("maps i18n language tags to filter languages", () => {
    expect(toFilterLanguage("vi")).toBe("vi");
    expect(toFilterLanguage("vi-VN")).toBe("vi");
    expect(toFilterLanguage("en-US")).toBe("en");
    expect(toFilterLanguage(undefined)).toBe("en");
    // Test-stubbed useTranslation may omit i18n entirely.
    expect(filterLanguageFromI18n({})).toBe("en");
    expect(filterLanguageFromI18n({ i18n: { language: "vi" } })).toBe("vi");
  });

  it("separates free text from structured conditions", () => {
    const q = analyzeSearchQuery("remix type:flac -contain:live", "en");
    expect(q.freeText).toBe("remix");
    expect(q.hasStructuredConditions).toBe(true);
    expect(q.structuredFilter.conditions).toHaveLength(2);
    expect(q.hasErrors).toBe(false);
  });

  it("keeps vi no-diacritic aliases gated by language", () => {
    expect(hasStructuredFilterConditions("loai:flac", "en")).toBe(false);
    expect(hasStructuredFilterConditions("loai:flac", "vi")).toBe(true);
    const en = analyzeSearchQuery("loai:flac", "en");
    expect(en.hasStructuredConditions).toBe(false);
    expect(en.freeText).toBe("");
    expect(en.hasErrors).toBe(true);
  });

  it("does not let an invalid condition discard valid ones or free text", () => {
    const q = analyzeSearchQuery("song type:flac size:abc", "en");
    expect(q.hasErrors).toBe(true);
    expect(q.freeText).toBe("song");
    expect(q.structuredFilter.conditions).toHaveLength(1);
    expect(q.structuredFilter.conditions[0]?.canonical).toBe("type:flac");
  });

  it("treats a plain query as free text only", () => {
    const q = analyzeSearchQuery("doi thay", "vi");
    expect(q.freeText).toBe("doi thay");
    expect(q.hasStructuredConditions).toBe(false);
    expect(q.hasErrors).toBe(false);
    expect(hasStructuredFilterConditions("doi thay", "vi")).toBe(false);
  });
});
