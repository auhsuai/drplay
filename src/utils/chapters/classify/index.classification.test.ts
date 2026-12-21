import { describe, expect, it } from "vitest";
import { SKIP_CATEGORIES } from "../../skipSegments/types";
import {
  CLASSIFICATION_THRESHOLD,
  EXACT_TITLE_WEIGHT,
  POSITION_BOOST_WEIGHT,
  TOKEN_WEIGHT,
  classifyChapter,
} from "./index";
import {
  classifyAt,
  classifyTitle,
  kindOf,
  MAIN_CONTENT_TITLES,
  MULTILINGUAL_SAMPLES,
  REAL_FILE_CHAPTERS,
  TRAP_TITLES,
} from "./classify.testUtils";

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
