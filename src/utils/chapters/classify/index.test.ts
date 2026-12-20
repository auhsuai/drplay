import { describe, expect, it } from "vitest";
import { SKIP_CATEGORIES } from "../../skipSegments/types";
import type { ChapterInput, ChapterKind } from "../types";
import {
  CLASSIFICATION_THRESHOLD,
  EXACT_TITLE_WEIGHT,
  POSITION_BOOST_WEIGHT,
  TOKEN_WEIGHT,
  classifyChapter,
  normalizeChapterTitle,
} from "./index";

/**
 * The duration of the file the user actually reported. Every position-sensitive
 * case below uses it, so the ratios in the assertions are the ones the real file
 * produces instead of made-up ones.
 */
const TRACK_DURATION = 1418.048;

/**
 * Title-only classification: `end === start` and `duration === 0` mean "no
 * timing context", which is exactly the state a folder scan is in before any
 * player has opened the file.
 */
function classifyTitle(title: string): ReturnType<typeof classifyChapter> {
  return classifyChapter({ title, start: 0, end: 0, duration: 0 });
}

function classifyAt(
  title: string,
  start: number,
  end: number,
  duration = TRACK_DURATION,
): ReturnType<typeof classifyChapter> {
  return classifyChapter({ title, start, end, duration });
}

function kindOf(title: string): ChapterKind | null {
  return classifyTitle(title).kind;
}

// ---------------------------------------------------------------------------
// 1. The user's real file. This is the test the whole feature exists for.
// ---------------------------------------------------------------------------

/**
 * Verbatim from `mpv chapter-list` of
 * `[A&C] One Piece - 0125 [DVDrip] [Multi-Audio-Subs] [v2] [3D77B06F].mkv`.
 * Spanish chapter titles: `Parte`, `por`, `Adelanto`.
 */
const REAL_FILE_CHAPTERS: readonly ChapterInput[] = [
  { title: "Intro", start: 0, end: 26.151, duration: TRACK_DURATION },
  {
    title: 'Opening 03 - "Hikari E" por The Babystars',
    start: 26.151,
    end: 110.544,
    duration: TRACK_DURATION,
  },
  { title: "Parte A", start: 110.544, end: 710.543, duration: TRACK_DURATION },
  { title: "Parte B", start: 710.543, end: 1314.547, duration: TRACK_DURATION },
  {
    title: 'Ending 08 - "Shining ray" por Janne Da Arc',
    start: 1314.547,
    end: 1385.551,
    duration: TRACK_DURATION,
  },
  {
    title: "Adelanto",
    start: 1385.551,
    end: 1418.016,
    duration: TRACK_DURATION,
  },
];

describe("classifyChapter — the user's real file", () => {
  it("maps the six chapters to intro, intro, null, null, outro, preview", () => {
    const kinds = REAL_FILE_CHAPTERS.map(
      (chapter) => classifyChapter(chapter).kind,
    );
    expect(kinds).toEqual(["intro", "intro", null, null, "outro", "preview"]);
  });

  it("never paints the two main-content chapters", () => {
    const classifications = REAL_FILE_CHAPTERS.map((chapter) =>
      classifyChapter(chapter),
    );
    // `Parte A` / `Parte B` are the bug this classifier exists to prevent.
    expect(classifications[2]?.kind).toBeNull();
    expect(classifications[2]?.score).toBe(0);
    expect(classifications[2]?.reason).toContain("whitelist");
    expect(classifications[3]?.kind).toBeNull();
    expect(classifications[3]?.score).toBe(0);
  });

  it("explains each positive verdict with a machine-readable reason", () => {
    const classifications = REAL_FILE_CHAPTERS.map((chapter) =>
      classifyChapter(chapter),
    );
    // The reason quotes the NORMALISED phrase, which is what the matcher sees.
    expect(classifications[0]?.reason).toMatch(/^exact:en:intro/);
    expect(classifications[1]?.reason).toMatch(/^ordinal-prefix:en:opening/);
    expect(classifications[4]?.reason).toMatch(/^ordinal-prefix:en:ending/);
    expect(classifications[5]?.reason).toMatch(/^exact:es:adelanto/);
  });

  it("gives every positive verdict at least the classification threshold", () => {
    for (const chapter of REAL_FILE_CHAPTERS) {
      const classification = classifyChapter(chapter);
      if (classification.kind !== null) {
        expect(classification.score).toBeGreaterThanOrEqual(
          CLASSIFICATION_THRESHOLD,
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Normalisation, step by step.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 3. Whitelist: main content must never be painted or skipped.
// ---------------------------------------------------------------------------

/**
 * Every entry here is content, not a skippable segment. The list mixes the
 * languages whose releases the user actually has, plus the generic numbering
 * patterns every encoder invents.
 */
const MAIN_CONTENT_TITLES: readonly string[] = [
  "Parte A",
  "Parte B",
  "Part A",
  "Part B",
  "Part C",
  "Part 1",
  "Part 2",
  "Chapter 1",
  "Chapter 01",
  "Scene 1",
  "Scene 01",
  "Section 1",
  "Episode 5",
  "章节 1",
  "章節 1",
  "챕터 1",
  "Capítulo 1",
  "Capítulo 01",
  "Cap 1",
  "(1)",
  "1",
  "01",
  "本編",
  "前編",
  "後編",
  "アバン",
  "アバンタイトル",
  "avant title",
  "avant",
  "cold open",
  "prologue",
  "main story",
  "main part",
  "epilogue",
  "after credits",
  "after-credits",
  "post credits",
  "mid credits",
  "stinger",
  "special",
  "ova",
  "彩蛋",
  "小剧场",
  "正片",
  "番外",
  "序幕剧情",
  "본편",
  "에필로그",
  "phần chính",
  "nội dung chính",
  "основная часть",
  "эпилог",
  "parte principal",
  "partie principale",
  "bölüm a",
];

describe("whitelist — main content is never a skip kind", () => {
  it.each(MAIN_CONTENT_TITLES)("%s → null", (title) => {
    const classification = classifyTitle(title);
    expect(classification.kind).toBeNull();
    expect(classification.score).toBe(0);
    expect(classification.reason).toEqual(expect.any(String));
  });

  it("resolves the Vietnamese phần tiếp theo collision in favour of main content", () => {
    // `phần tiếp theo` also reads like "the next part" (a preview). A wrong skip
    // is far worse than a missed one, so the whitelist wins; see classify.ts.
    expect(kindOf("Phần tiếp theo")).toBeNull();
    expect(classifyTitle("Phần tiếp theo").reason).toContain("whitelist");
    // The REAL preview phrase still classifies.
    expect(kindOf("Phần giới thiệu tập sau")).toBe("preview");
  });

  it("does not let a whitelist entry veto a title that merely contains it", () => {
    // 序章 is Japanese main content, but 序章曲 is an intro theme. A whitelist
    // entry must match the WHOLE title, never a substring.
    expect(kindOf("序章")).toBeNull();
    expect(kindOf("序章曲")).toBe("intro");
  });

  it("strips generic numbering before keyword scoring", () => {
    expect(kindOf("Chapter 1 - Opening")).toBe("intro");
    expect(kindOf("Episode 5 - Ending")).toBe("outro");
    expect(kindOf("Chapter 1 - The Beginning")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. False-positive traps. Short tokens must never match inside longer words.
// ---------------------------------------------------------------------------

const TRAP_TITLES: readonly string[] = [
  "Stop",
  "Hope",
  "Red",
  "Episode",
  "Adventure",
  "Ending the War",
  "The Ending Begins",
  "Opening Night",
  "Credits Roll",
  "Endless Nights",
  "Redacted",
  "The CM Song",
  "Added Value",
  "The Preface",
  "Edgar",
];

describe("false-positive traps", () => {
  it.each(TRAP_TITLES)("%s → null", (title) => {
    expect(classifyTitle(title).kind).toBeNull();
  });

  it("keeps the trap positions realistic instead of hiding behind a veto", () => {
    // These are the positions a real file would give them: early for "The
    // Ending Begins", mid-file for the rest. None of them may become a skip.
    expect(classifyAt("The Ending Begins", 12, 102).kind).toBeNull();
    expect(classifyAt("Opening Night", 0, 95).kind).toBeNull();
    expect(classifyAt("Credits Roll", 1200, 1400).kind).toBeNull();
    expect(classifyAt("Ending the War", 300, 900).kind).toBeNull();
  });

  it("matches a short token only as a whole word, never as a substring", () => {
    // `op` inside `opening`/`stop`, `ed` inside `episode`, `cm` inside `the cm song`.
    expect(kindOf("op")).toBe("intro");
    expect(kindOf("Stop")).toBeNull();
    expect(kindOf("ed")).toBe("outro");
    expect(kindOf("Episode")).toBeNull();
    expect(kindOf("cm")).toBe("sponsor");
    expect(kindOf("The CM Song")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5. Multi-language coverage: every kind reachable from ≥ 3 languages.
// ---------------------------------------------------------------------------

const MULTILINGUAL_SAMPLES: readonly {
  readonly kind: ChapterKind;
  readonly titles: readonly string[];
}[] = [
  {
    kind: "intro",
    titles: [
      "Opening",
      "オープニング",
      "片头曲",
      "заставка",
      "mở đầu",
      "açılış",
    ],
  },
  {
    kind: "outro",
    titles: [
      "Ending",
      "エンディング",
      "片尾曲",
      "эндинг",
      "kết thúc",
      "créditos finales",
    ],
  },
  {
    kind: "recap",
    titles: [
      "Previously on",
      "前回のあらすじ",
      "前情提要",
      "지난 이야기",
      "resumen",
      "ранее",
    ],
  },
  {
    kind: "preview",
    titles: [
      "Next episode preview",
      "次回予告",
      "下集预告",
      "adelanto",
      "анонс",
      "xem trước",
    ],
  },
  {
    kind: "sponsor",
    titles: [
      "Commercial break",
      "提供",
      "赞助商",
      "협찬사",
      "pausa comercial",
      "реклама",
    ],
  },
];

describe("multi-language coverage", () => {
  it.each(MULTILINGUAL_SAMPLES)(
    "$kind is reachable from 3+ languages",
    (sample) => {
      const languages = new Set(
        sample.titles.map((title) => classifyTitle(title).reason.split(":")[1]),
      );
      expect(languages.size).toBeGreaterThanOrEqual(3);
      for (const title of sample.titles) {
        expect(classifyTitle(title).kind).toBe(sample.kind);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// 6. NFKC + surrounding brackets on real-world titles.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 7. Diacritics: match-only folding, both spellings reach the same verdict.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 8. Unknown duration / unknown length must not disable keyword matching.
// ---------------------------------------------------------------------------

describe("unknown timing context", () => {
  it("classifies from the title alone when duration is 0", () => {
    expect(
      classifyChapter({ title: "Opening", start: 900, end: 930, duration: 0 })
        .kind,
    ).toBe("intro");
    expect(
      classifyChapter({ title: "Ending", start: 5, end: 35, duration: 0 }).kind,
    ).toBe("outro");
  });

  it("does not apply the out-of-position veto when duration is unknown", () => {
    // Same title/time WOULD be vetoed with a known duration (see below).
    expect(classifyAt("Opening", 900, 930, 0).kind).toBe("intro");
    expect(classifyAt("Opening", 900, 930).kind).toBeNull();
  });

  it("treats NaN duration as unknown", () => {
    expect(
      classifyChapter({
        title: "Adelanto",
        start: 1385,
        end: 1418,
        duration: Number.NaN,
      }).kind,
    ).toBe("preview");
  });

  it("keeps keyword matching when the chapter length is unknown (end <= start)", () => {
    const classification = classifyAt("Opening", 10, 10);
    expect(classification.kind).toBe("intro");
    expect(classification.score).toBe(EXACT_TITLE_WEIGHT);
  });
});

// ---------------------------------------------------------------------------
// 9. Position and duration constraints: boosts and hard vetoes.
// ---------------------------------------------------------------------------

describe("position and duration constraints", () => {
  it("boosts an early, short intro", () => {
    const boosted = classifyAt("Opening", 0, 90);
    const unboosted = classifyAt("Opening", 60, 600);
    expect(boosted.score).toBe(EXACT_TITLE_WEIGHT + POSITION_BOOST_WEIGHT);
    expect(unboosted.score).toBe(EXACT_TITLE_WEIGHT);
    expect(boosted.reason).toContain("position:early");
  });

  it("hard-vetoes an intro in the back half", () => {
    const classification = classifyAt("Opening", 900, 930);
    expect(classification.kind).toBeNull();
    expect(classification.score).toBe(0);
    expect(classification.reason).toContain("veto");
  });

  it("boosts a late outro", () => {
    const boosted = classifyAt("Ending", 1300, 1380);
    const unboosted = classifyAt("Ending", 800, 900);
    expect(boosted.score).toBe(EXACT_TITLE_WEIGHT + POSITION_BOOST_WEIGHT);
    expect(boosted.reason).toContain("position:late");
    expect(unboosted.score).toBe(EXACT_TITLE_WEIGHT);
  });

  it("hard-vetoes an outro in the front half to protect main-content titles", () => {
    const classification = classifyAt("The Ending", 100, 130);
    // `The Ending` is not an exact table entry, so it is not even a candidate;
    // the bare `Ending` case is what the veto protects.
    expect(classification.kind).toBeNull();
    const vetoed = classifyAt("Ending", 100, 130);
    expect(vetoed.kind).toBeNull();
    expect(vetoed.reason).toContain("veto");
  });

  it("boosts a late, 15–60s preview", () => {
    const boosted = classifyAt("Adelanto", 1385.551, 1418.016);
    const unboosted = classifyAt("Adelanto", 600, 900);
    expect(boosted.score).toBe(EXACT_TITLE_WEIGHT + POSITION_BOOST_WEIGHT);
    expect(boosted.reason).toContain("position:late");
    expect(unboosted.score).toBe(EXACT_TITLE_WEIGHT);
  });

  it("does NOT hard-veto a preview that sits before the credits", () => {
    // Some releases put the next-episode preview mid-roll; a hard veto would
    // lose it, and a preview is cheap to skip wrongly.
    expect(classifyAt("Next episode preview", 700, 730).kind).toBe("preview");
  });

  it("boosts a short sponsor bumper", () => {
    const shortBumper = classifyAt("提供", 700, 705);
    const longBlock = classifyAt("提供", 700, 900);
    expect(shortBumper.score).toBe(EXACT_TITLE_WEIGHT + POSITION_BOOST_WEIGHT);
    expect(longBlock.score).toBe(EXACT_TITLE_WEIGHT);
  });

  it("boosts an early 20–120s recap", () => {
    const boosted = classifyAt("Previously on", 5, 65);
    const unboosted = classifyAt("Previously on", 500, 560);
    expect(boosted.score).toBeGreaterThan(unboosted.score);
    expect(boosted.reason).toContain("position:early");
  });
});

// ---------------------------------------------------------------------------
// 10. Threshold: weak evidence must NOT become a skip.
// ---------------------------------------------------------------------------

describe("classification threshold", () => {
  it("returns null for a weak signal that scores below the threshold", () => {
    // 提供 is a 2-character CJK token: inside a longer title it is worth
    // TOKEN_WEIGHT (3), which is deliberately below the threshold on its own.
    const classification = classifyTitle("第5話 提供");
    expect(classification.kind).toBeNull();
    expect(classification.score).toBe(TOKEN_WEIGHT);
    expect(classification.score).toBeLessThan(CLASSIFICATION_THRESHOLD);
    expect(classification.reason).toContain("below-threshold");
  });

  it("lets a position boost carry the same weak signal over the threshold", () => {
    const classification = classifyAt("第5話 提供", 700, 708);
    expect(classification.kind).toBe("sponsor");
    expect(classification.score).toBe(TOKEN_WEIGHT + POSITION_BOOST_WEIGHT);
    expect(classification.score).toBeGreaterThanOrEqual(
      CLASSIFICATION_THRESHOLD,
    );
  });

  it("returns null for a title with no signal at all", () => {
    const classification = classifyTitle("Some Chapter Nobody Named");
    expect(classification.kind).toBeNull();
    expect(classification.score).toBe(0);
    expect(classification.reason).toContain("no-match");
  });

  it("returns null for an empty title", () => {
    expect(classifyTitle("   ").kind).toBeNull();
    expect(classifyTitle("").reason).toContain("empty");
  });
});

// ---------------------------------------------------------------------------
// 11. `other` is structurally unreachable.
// ---------------------------------------------------------------------------

describe("the catch-all category is never emitted", () => {
  it("never returns other, for any title in this suite", () => {
    const titles = [
      ...MAIN_CONTENT_TITLES,
      ...TRAP_TITLES,
      ...MULTILINGUAL_SAMPLES.flatMap((sample) => sample.titles),
      "Parte A",
      "Parte B",
      "Some Chapter Nobody Named",
      "",
    ];
    for (const title of titles) {
      const { kind } = classifyTitle(title);
      // `other` means "user-drawn segment of unknown kind"; emitting it here
      // would paint main content, which is the bug we are preventing.
      expect(kind).not.toBe("other");
      if (kind !== null) {
        expect(SKIP_CATEGORIES).toContain(kind);
      }
    }
  });
});
