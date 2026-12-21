import { describe, expect, it } from "vitest";
import { normalizeChapterTitle } from "./index";
import { kindOf } from "./classify.testUtils";

describe("normalizeChapterTitle", () => {
  it("step 1 — folds full-width Latin, digits and Roman numerals via NFKC", () => {
    expect(normalizeChapterTitle("ＯＰ")).toBe("op");
    expect(normalizeChapterTitle("ＥＤ")).toBe("ed");
    expect(normalizeChapterTitle("ＣＭ")).toBe("cm");
    // NFKC proves itself here: without it the result would still contain
    // full-width glyphs. Step 7 then drops the ordinal, as it must.
    expect(normalizeChapterTitle("ＯＰ１")).toBe("op");
    expect(normalizeChapterTitle("２")).toBe("2");
    // Ⅱ has no canonical decomposition of its own; NFKC is what turns it into II.
    expect(normalizeChapterTitle("Ⅱ")).toBe("ii");
  });

  it("step 2 — strips surrounding brackets and punctuation from both ends", () => {
    expect(normalizeChapterTitle("[OP]")).toBe("op");
    expect(normalizeChapterTitle("【予告】")).toBe("予告");
    expect(normalizeChapterTitle("(Ending)")).toBe("ending");
    expect(normalizeChapterTitle("「次回予告」")).toBe("次回予告");
    expect(normalizeChapterTitle("【 次回予告 】")).toBe("次回予告");
    expect(normalizeChapterTitle("『アバン』")).toBe("アバン");
  });

  it("step 3 — lowercases locale-independently", () => {
    expect(normalizeChapterTitle("ENDING")).toBe("ending");
    expect(normalizeChapterTitle("Adelanto")).toBe("adelanto");
  });

  it("step 4 — strips Latin diacritics without touching the stored title", () => {
    expect(normalizeChapterTitle("mở đầu")).toBe("mo dau");
    expect(normalizeChapterTitle("Tóm tắt")).toBe("tom tat");
    expect(normalizeChapterTitle("créditos")).toBe("creditos");
    expect(normalizeChapterTitle("açılış müziği")).toBe("acilis muzigi");
    const raw = "Mở Đầu";
    expect(normalizeChapterTitle(raw)).toBe("mo dau");
    // Match-only: the caller's string is never mutated.
    expect(raw).toBe("Mở Đầu");
  });

  it("step 5 — collapses whitespace runs and trims", () => {
    expect(normalizeChapterTitle("  commercial    break  ")).toBe(
      "commercial break",
    );
    expect(normalizeChapterTitle("  opening \t theme \n")).toBe(
      "opening theme",
    );
  });

  it("step 6 — turns separators into single spaces", () => {
    expect(normalizeChapterTitle("part_a")).toBe("part a");
    expect(normalizeChapterTitle("part_a")).toBe("part a");
    expect(normalizeChapterTitle("END/ED")).toBe("end ed");
    expect(normalizeChapterTitle("cm・1")).toBe("cm");
    expect(normalizeChapterTitle("次回・予告")).toBe("次回 予告");
  });

  it("step 7 — strips a trailing ordinal but keeps a bare number", () => {
    expect(normalizeChapterTitle("Chapter 01")).toBe("chapter");
    expect(normalizeChapterTitle("op 2")).toBe("op");
    expect(normalizeChapterTitle("Opening 03")).toBe("opening");
    expect(normalizeChapterTitle("op #2")).toBe("op");
    expect(normalizeChapterTitle("Part II")).toBe("part");
    // A bare number IS the whole title, so there is no base left to keep.
    expect(normalizeChapterTitle("01")).toBe("01");
    expect(normalizeChapterTitle("#2")).toBe("#2");
  });

  it("is total: empty and whitespace-only titles normalise to the empty string", () => {
    expect(normalizeChapterTitle("")).toBe("");
    expect(normalizeChapterTitle("   ")).toBe("");
  });
});

describe("NFKC and bracket folding", () => {
  it("classifies full-width abbreviation chapters", () => {
    expect(kindOf("ＯＰ")).toBe("intro");
    expect(kindOf("ＯＰ１")).toBe("intro");
    expect(kindOf("ＥＤ")).toBe("outro");
    expect(kindOf("ＣＭ")).toBe("sponsor");
  });

  it("classifies bracketed titles", () => {
    expect(kindOf("[OP]")).toBe("intro");
    expect(kindOf("【予告】")).toBe("preview");
    expect(kindOf("(Ending)")).toBe("outro");
    expect(kindOf("【次回予告】")).toBe("preview");
    expect(kindOf("「提供」")).toBe("sponsor");
  });

  it("treats a full-width digit alone as generic numbering, not a skippable kind", () => {
    expect(kindOf("２")).toBeNull();
    expect(kindOf("01")).toBeNull();
  });
});

describe("diacritic folding", () => {
  it("matches mở đầu and mo dau identically", () => {
    expect(kindOf("mở đầu")).toBe("intro");
    expect(kindOf("mo dau")).toBe("intro");
  });

  it("matches Tóm tắt and Tom tat identically", () => {
    expect(kindOf("Tóm tắt")).toBe("recap");
    expect(kindOf("Tom tat")).toBe("recap");
  });

  it("matches accent-less Spanish and Portuguese too", () => {
    expect(kindOf("créditos finales")).toBe("outro");
    expect(kindOf("creditos finales")).toBe("outro");
    expect(kindOf("introdução")).toBe("intro");
    expect(kindOf("introducao")).toBe("intro");
  });
});
