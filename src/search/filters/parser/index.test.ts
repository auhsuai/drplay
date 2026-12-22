import { describe, expect, it } from "vitest";
import {
  applySuggestion,
  chipsFromConditions,
  editChip,
  getSuggestions,
  parseFilter,
  parseFilterChips,
  removeChip,
  replaceSpan,
  serializeChips,
  tokenizeFilterInput,
} from "..";
import type { NumericInterval, ParsedFilter } from "..";

const EN = { language: "en" as const };
const VI = { language: "vi" as const };

function parseEn(input: string): ParsedFilter {
  return parseFilter(input, EN);
}
function parseVi(input: string): ParsedFilter {
  return parseFilter(input, VI);
}

function intervals(
  parsed: ParsedFilter,
  index = 0,
): readonly NumericInterval[] {
  const c = parsed.conditions[index];
  if (c === undefined || c.type !== "field")
    throw new Error("expected field condition");
  if (c.constraint.type !== "numeric" && c.constraint.type !== "recentAge") {
    throw new Error("expected numeric constraint");
  }
  return c.constraint.intervals;
}

describe("tokenizer", () => {
  it("respects quotes and keeps spans", () => {
    const input = 'artist:"Son Tung" album:x';
    expect(tokenizeFilterInput(input)).toEqual([
      { raw: 'artist:"Son Tung"', start: 0, end: 17, quoted: false },
      { raw: "album:x", start: 18, end: 25, quoted: false },
    ]);
  });

  it("keeps quoted phrases with spaces as one token", () => {
    const tokens = tokenizeFilterInput('"exact phrase" tail');
    expect(tokens.map((t) => t.raw)).toEqual(['"exact phrase"', "tail"]);
    expect(tokens[0]?.quoted).toBe(true);
  });
});

describe("language gating and aliases", () => {
  it("accepts English aliases in en and vi, vi aliases only in vi", () => {
    const en = parseEn("loai:flac");
    expect(en.conditions).toHaveLength(0);
    expect(en.errors[0]?.code).toBe("UNKNOWN_FIELD");

    const vi = parseVi("loai:flac");
    expect(vi.errors).toHaveLength(0);
    expect(vi.conditions[0]?.canonical).toBe("type:flac");

    const viEnglish = parseVi("type:flac");
    expect(viEnglish.errors).toHaveLength(0);
    expect(viEnglish.conditions[0]?.canonical).toBe("type:flac");
  });

  it("rejects diacritic aliases with a no-diacritic suggestion", () => {
    const vi = parseVi("loại:flac");
    expect(vi.conditions).toHaveLength(0);
    expect(vi.errors[0]).toMatchObject({
      code: "DIACRITICS_NOT_ALLOWED",
      raw: "loại:flac",
      start: 0,
      end: 4,
      replaceStart: 0,
      replaceEnd: 9,
      suggestion: "loai:flac",
      severity: "error",
    });
    const en = parseEn("loại:flac");
    expect(en.conditions).toHaveLength(0);
    expect(en.errors).toHaveLength(1);
  });

  it("gates vi operator aliases and keeps exact underscore", () => {
    expect(parseVi("chua:abc").conditions[0]?.canonical).toBe("contain:abc");
    expect(parseEn("chua:abc").errors[0]?.code).toBe("UNKNOWN_FIELD");
    expect(parseVi("khong_chua:abc").conditions[0]?.canonical).toBe(
      "-contain:abc",
    );
    expect(parseVi("khongchua:abc").errors[0]?.code).toBe("UNKNOWN_FIELD");
    expect(parseVi("chuaro:chatluong").conditions[0]).toMatchObject({
      type: "missing",
      field: "quality",
      negated: false,
      canonical: "missing:quality",
    });
    expect(parseVi("thieu:bia").conditions[0]).toMatchObject({
      type: "missing",
      field: "cover",
      canonical: "missing:cover",
    });
    expect(parseVi("sau:2026-01-01").conditions[0]?.canonical).toBe(
      "modified:>=2026-01-01",
    );
    expect(parseVi("truoc:01/01/2026").conditions[0]?.canonical).toBe(
      "modified:<=2026-01-01",
    );
    expect(parseEn("sau:2026-01-01").errors[0]?.code).toBe("UNKNOWN_FIELD");
  });

  it("suggests a close field alias on unknown fields", () => {
    const parsed = parseEn("siz:10mb");
    expect(parsed.conditions).toHaveLength(0);
    expect(parsed.errors[0]).toMatchObject({
      code: "UNKNOWN_FIELD",
      raw: "siz:10mb",
      suggestion: "size:10mb",
    });
    expect(parseEn("missng:cover").errors[0]?.suggestion).toBe("missing:cover");
    expect(parseEn("playcount:>2").conditions[0]?.canonical).toBe("plays:>2");
  });

  it("does not treat hyphens inside ISO dates or negative values as negation", () => {
    const date = parseEn("modified:2026-01-01");
    expect(date.errors).toHaveLength(0);
    expect(date.conditions[0]?.canonical).toBe("modified:2026-01-01");
    const negative = parseEn("size:-10mb");
    expect(negative.conditions).toHaveLength(0);
    expect(negative.errors[0]?.code).toBe("INVALID_VALUE");
    const text = parseEn("-2026-01-01");
    expect(text.errors).toHaveLength(0);
    expect(text.conditions[0]).toMatchObject({
      type: "text",
      text: "-2026-01-01",
    });
  });

  it("detects boolean and source contradictions", () => {
    const watched = parseEn("watched:true watched:false type:audio");
    expect(watched.conditions.map((c) => c.canonical)).toEqual(["type:audio"]);
    expect(watched.errors.map((e) => e.code)).toEqual([
      "CONTRADICTION",
      "CONTRADICTION",
    ]);
    const source = parseEn("source:drive source:telegram type:audio");
    expect(source.conditions.map((c) => c.canonical)).toEqual(["type:audio"]);
    expect(source.errors).toHaveLength(2);
  });
});

describe("numeric fields", () => {
  it("parses 1024-based sizes, units and decimals", () => {
    expect(intervals(parseEn("size:10mb"))).toEqual([
      {
        low: 10485760,
        lowInclusive: true,
        high: 10485760,
        highInclusive: true,
      },
    ]);
    expect(intervals(parseEn("size:1.5gb"))[0]?.low).toBe(1610612736);
    expect(intervals(parseEn("size:1024"))[0]?.low).toBe(1024);
    expect(intervals(parseEn('size:"10 mb"'))[0]?.low).toBe(10485760);
    expect(intervals(parseEn("size:10 mb"))[0]?.low).toBe(10485760);
    expect(intervals(parseEn("size:>10 MB"))[0]?.low).toBe(10485760);
    expect(intervals(parseEn("duration:2 m"))[0]?.low).toBe(120);
    expect(intervals(parseVi("dungluong:2tb"))[0]?.low).toBe(2 * 1024 ** 4);
  });

  it("parses comparisons, closed ranges, OR lists and != exactly", () => {
    const gt = parseEn("size:>10mb");
    expect(intervals(gt)).toEqual([
      { low: 10485760, lowInclusive: false, high: null, highInclusive: false },
    ]);
    const range = parseEn("size:10mb-100mb");
    expect(intervals(range)).toEqual([
      {
        low: 10485760,
        lowInclusive: true,
        high: 104857600,
        highInclusive: true,
      },
    ]);
    const or = parseEn("size:10mb|20mb");
    expect(intervals(or)).toHaveLength(2);
    const comma = parseEn("size:10mb,20mb");
    expect(intervals(comma)).toHaveLength(2);
    const neq = parseEn("size:!=10mb");
    expect(intervals(neq)).toHaveLength(2);
    expect(
      intervals(neq).some((i) => i.low === 10485760 && !i.lowInclusive),
    ).toBe(true);
  });

  it("treats reversed inline ranges as errors with swapped suggestion", () => {
    const parsed = parseEn("size:100mb-10mb");
    expect(parsed.conditions).toHaveLength(0);
    expect(parsed.errors[0]).toMatchObject({
      code: "REVERSED_RANGE",
      suggestion: "size:10mb-100mb",
    });
  });

  it("supports chained comparisons and tightens dominated bounds", () => {
    const chained = parseEn("size:>10mb <100mb");
    expect(chained.errors).toHaveLength(0);
    expect(chained.conditions).toHaveLength(2);
    expect(chained.conditions.map((c) => c.canonical)).toEqual([
      "size:>10485760",
      "size:<104857600",
    ]);

    const tightened = parseEn("size:>10mb >20mb <=100mb <200mb");
    expect(tightened.errors).toHaveLength(0);
    expect(tightened.conditions.map((c) => c.canonical)).toEqual([
      "size:>20971520",
      "size:<=104857600",
    ]);
  });

  it("deduplicates identical conditions", () => {
    const parsed = parseEn("size:>10mb size:>10mb type:flac type:flac");
    expect(parsed.conditions.map((c) => c.canonical)).toEqual([
      "size:>10485760",
      "type:flac",
    ]);
  });

  it("reports contradictions on both conditions, omits the field and keeps other filters", () => {
    const parsed = parseEn("size:>100mb <10mb type:flac");
    expect(parsed.conditions.map((c) => c.canonical)).toEqual(["type:flac"]);
    expect(parsed.errors).toHaveLength(2);
    expect(parsed.errors.map((e) => e.code)).toEqual([
      "CONTRADICTION",
      "CONTRADICTION",
    ]);
    expect(parsed.errors.map((e) => e.raw)).toEqual(["size:>100mb", "<10mb"]);
    expect(parsed.errors[0]?.suggestion).toContain("size:>");
    expect(parsed.errors[0]?.suggestion).toContain("size:<");
  });

  it("parses clock durations and unit suffixes to seconds", () => {
    expect(intervals(parseEn("duration:90"))[0]?.low).toBe(90);
    expect(intervals(parseEn("duration:90s"))[0]?.low).toBe(90);
    expect(intervals(parseEn("duration:1:30"))[0]?.low).toBe(90);
    expect(intervals(parseEn("duration:01:02:03"))[0]?.low).toBe(3723);
    expect(intervals(parseEn("duration:2m"))[0]?.low).toBe(120);
    expect(intervals(parseEn("duration:1.5h"))[0]?.low).toBe(5400);
    expect(parseEn("duration:1:60").errors[0]?.code).toBe("INVALID_VALUE");
  });

  it("parses bitrate, bit depth, sample rate, year and plays", () => {
    expect(intervals(parseEn("bitrate:320k"))[0]?.low).toBe(320);
    expect(intervals(parseEn("bitrate:>=320"))[0]?.low).toBe(320);
    expect(intervals(parseEn("bitdepth:24bit"))[0]?.low).toBe(24);
    expect(intervals(parseVi("dosau:16"))[0]?.low).toBe(16);
    expect(intervals(parseEn("samplerate:44.1khz"))[0]?.low).toBe(44100);
    expect(intervals(parseEn("sample_rate:>=48000"))[0]?.low).toBe(48000);
    expect(intervals(parseEn("year:2020-2026"))).toEqual([
      { low: 2020, lowInclusive: true, high: 2026, highInclusive: true },
    ]);
    expect(parseEn("year:26").errors[0]?.code).toBe("INVALID_VALUE");
    expect(intervals(parseEn("plays:>=5"))[0]?.low).toBe(5);
  });

  it("accepts explicit unknown values on numeric fields and rejects mixed", () => {
    const unknown = parseEn("size:unknown");
    expect(unknown.errors).toHaveLength(0);
    expect(unknown.conditions[0]).toMatchObject({
      type: "field",
      field: "size",
      constraint: { type: "unknown" },
      negated: false,
      canonical: "size:unknown",
    });
    const viUnknown = parseVi("dungluong:chua_ro");
    expect(viUnknown.conditions[0]?.canonical).toBe("size:unknown");
    const negated = parseEn("-size:unknown");
    expect(negated.conditions[0]).toMatchObject({
      negated: true,
      canonical: "-size:unknown",
    });
    expect(parseEn("size:unknown|10mb").errors[0]?.code).toBe("INVALID_VALUE");
    expect(parseEn("size:unknown size:10mb").errors[0]?.code).toBe(
      "CONTRADICTION",
    );
  });
});

describe("date fields", () => {
  it("accepts dd/mm/yyyy, yyyy/mm/dd and ISO yyyy-mm-dd", () => {
    const a = parseEn("modified:01/01/2026");
    const b = parseEn("modified:2026/01/01");
    const c = parseEn("modified:2026-01-01");
    for (const parsed of [a, b, c]) {
      expect(parsed.errors).toHaveLength(0);
      expect(parsed.conditions).toHaveLength(1);
      expect(parsed.conditions[0]?.canonical).toBe("modified:2026-01-01");
    }
  });

  it("rejects 2-digit years", () => {
    const parsed = parseEn("modified:01/01/26");
    expect(parsed.conditions).toHaveLength(0);
    expect(parsed.errors[0]?.code).toBe("INVALID_DATE");
  });

  it("parses per-component ranges and shorthands", () => {
    const full = parseEn("modified:01-09/03-07/2023-2025");
    expect(full.errors).toHaveLength(0);
    expect(full.conditions[0]?.type).toBe("field");
    const c = full.conditions[0];
    if (c?.type !== "field" || c.constraint.type !== "date")
      throw new Error("date");
    expect(c.constraint.boxes).toEqual([
      {
        yearMin: 2023,
        yearMax: 2025,
        monthMin: 3,
        monthMax: 7,
        dayMin: 1,
        dayMax: 9,
      },
    ]);

    const dayRange = parseEn("modified:01-30/12/2026");
    expect(dayRange.errors).toHaveLength(0);
    const monthRange = parseEn("modified:30/09-12/2026");
    expect(monthRange.errors).toHaveLength(0);
    const yearRange = parseEn("modified:2/9/2025-2026");
    expect(yearRange.errors).toHaveLength(0);
    const ymRange = parseEn("modified:2023-2025/03-07/01-09");
    expect(ymRange.errors).toHaveLength(0);
  });

  it("validates days, months, leap days and reversed component ranges", () => {
    expect(parseEn("modified:29/02/2024").errors).toHaveLength(0);
    const nonLeap = parseEn("modified:29/02/2025");
    expect(nonLeap.errors[0]?.code).toBe("INVALID_DATE");
    expect(nonLeap.errors[0]?.suggestion).not.toBeNull();
    const badDay = parseEn("modified:32/01/2026");
    expect(badDay.errors[0]?.code).toBe("INVALID_DATE");
    expect(badDay.errors[0]?.suggestion).not.toBeNull();
    const badMonth = parseEn("modified:01/13/2026");
    expect(badMonth.errors[0]?.code).toBe("INVALID_DATE");
    expect(badMonth.errors[0]?.suggestion).not.toBeNull();
    const reversed = parseEn("modified:09-01/03/2026");
    expect(reversed.errors[0]).toMatchObject({
      code: "REVERSED_RANGE",
      suggestion: "modified:01-09/03/2026",
    });
  });

  it("supports comparison prefixes and != negation", () => {
    const ge = parseEn("modified:>=2026-01-01");
    expect(ge.errors).toHaveLength(0);
    expect(ge.conditions[0]?.canonical).toBe("modified:>=2026-01-01");
    const neq = parseEn("modified:!=2026-01-01");
    expect(neq.errors).toHaveLength(0);
    expect(neq.conditions[0]).toMatchObject({
      negated: true,
      canonical: "-modified:2026-01-01",
    });
    expect(parseEn("-modified:>=2026-01-01").conditions[0]).toMatchObject({
      negated: true,
      canonical: "-modified:>=2026-01-01",
    });
  });

  it("maps after/before to modified by default and supports field-qualified dates", () => {
    expect(parseEn("after:2026-01-01").conditions[0]?.canonical).toBe(
      "modified:>=2026-01-01",
    );
    expect(parseEn("before:31/01/2026").conditions[0]?.canonical).toBe(
      "modified:<=2026-01-31",
    );
    expect(parseEn("after:added:2026-01-01").conditions[0]?.canonical).toBe(
      "added:>=2026-01-01",
    );
    expect(parseEn("added:after:2026-01-01").conditions[0]?.canonical).toBe(
      "added:>=2026-01-01",
    );
    expect(parseVi("sau:added:2026-01-01").conditions[0]?.canonical).toBe(
      "added:>=2026-01-01",
    );
    expect(parseEn("after:telegram:2026-01-01").errors[0]?.code).toBe(
      "INVALID_VALUE",
    );
  });

  it("intersects after/before and flags reversed continuous ranges as contradiction", () => {
    const range = parseEn("after:2026-01-01 before:2026-01-31 type:audio");
    expect(range.errors).toHaveLength(0);
    expect(range.conditions.map((c) => c.canonical)).toEqual([
      "modified:>=2026-01-01",
      "modified:<=2026-01-31",
      "type:audio",
    ]);
    const reversed = parseEn("after:2026-02-01 before:2026-01-01 type:audio");
    expect(reversed.conditions.map((c) => c.canonical)).toEqual(["type:audio"]);
    expect(reversed.errors.map((e) => e.code)).toEqual([
      "CONTRADICTION",
      "CONTRADICTION",
    ]);
    expect(reversed.errors[0]?.suggestion).toBe(
      "modified:>=2026-01-01 modified:<=2026-02-01",
    );
  });

  it("tightens duplicate date bounds", () => {
    const parsed = parseEn(
      "after:2026-01-01 after:2026-02-01 before:2026-12-01 before:2026-06-01",
    );
    expect(parsed.errors).toHaveLength(0);
    expect(parsed.conditions.map((c) => c.canonical)).toEqual([
      "modified:>=2026-02-01",
      "modified:<=2026-06-01",
    ]);
  });
});

describe("enum, boolean, text and special fields", () => {
  it("parses type kinds, extensions, OR lists and suggests cross-field fixes", () => {
    const parsed = parseEn("type:.FLAC|mp3 audio");
    expect(parsed.conditions.map((c) => c.canonical)).toEqual([
      "type:flac|mp3",
      "audio",
    ]);
    const bad = parseEn("type:50mb");
    expect(bad.conditions).toHaveLength(0);
    expect(bad.errors[0]).toMatchObject({
      code: "INVALID_VALUE",
      suggestion: "size:50mb",
      field: "type",
      raw: "type:50mb",
      start: 5,
      end: 9,
      replaceStart: 0,
      replaceEnd: 9,
    });
    const sizeFlac = parseEn("size:flac");
    expect(sizeFlac.errors[0]).toMatchObject({
      code: "INVALID_VALUE",
      suggestion: "type:flac",
    });
  });

  it("parses source, scope and quality aliases", () => {
    expect(parseEn("source:google").conditions[0]?.canonical).toBe(
      "source:drive",
    );
    expect(parseEn("source:drive").conditions[0]?.canonical).toBe(
      "source:drive",
    );
    expect(parseEn("source:telegram").conditions[0]?.canonical).toBe(
      "source:telegram",
    );
    expect(parseEn("scope:current").conditions[0]?.canonical).toBe(
      "scope:folder",
    );
    expect(parseVi("phamvi:thuvien").conditions[0]?.canonical).toBe(
      "scope:library",
    );
    expect(parseEn("quality:hi-res").conditions[0]?.canonical).toBe(
      "quality:hires",
    );
    expect(parseEn("quality:aiff").conditions[0]?.canonical).toBe(
      "quality:aif",
    );
    expect(parseEn("quality:320kbps").conditions[0]?.canonical).toBe(
      "quality:320k",
    );
    expect(parseVi("chatluong:flac|lossless").conditions[0]?.canonical).toBe(
      "quality:flac|lossless",
    );
    expect(parseEn("source:youtube").errors[0]?.code).toBe("INVALID_VALUE");
  });

  it("gates boolean values by language and suggests corrections", () => {
    const vi = parseVi("danghe:co");
    expect(vi.errors).toHaveLength(0);
    expect(vi.conditions[0]?.canonical).toBe("watched:true");
    expect(parseVi("danghe:khong").conditions[0]?.canonical).toBe(
      "watched:false",
    );
    expect(parseEn("watched:co").errors[0]?.code).toBe("INVALID_VALUE");
    expect(parseEn("watched:tru").errors[0]).toMatchObject({
      code: "INVALID_VALUE",
      suggestion: "watched:true",
    });
    expect(parseEn("-watched:true").conditions[0]).toMatchObject({
      negated: true,
      canonical: "-watched:true",
    });
    expect(parseEn("cover:true|unknown").conditions[0]?.canonical).toBe(
      "cover:true|unknown",
    );
  });

  it("parses text fields, quoted values, unknown sentinel and quoting", () => {
    const parsed = parseEn('artist:"Son Tung" album:unknown');
    expect(parsed.errors).toHaveLength(0);
    expect(parsed.conditions.map((c) => c.canonical)).toEqual([
      'artist:"son tung"',
      "album:unknown",
    ]);
    const literal = parseEn('artist:"unknown"');
    expect(literal.conditions[0]?.canonical).toBe('artist:"unknown"');
    const c = literal.conditions[0];
    if (c?.type !== "field" || c.constraint.type !== "text")
      throw new Error("text");
    expect(c.constraint.values).toEqual(["unknown"]);
  });

  it("parses free text, quoted phrases and contain/not_contain", () => {
    const text = parseEn('"Son Tung" yeu');
    expect(text.conditions).toHaveLength(2);
    expect(text.conditions[0]).toMatchObject({
      type: "text",
      text: "son tung",
      quoted: true,
      canonical: '"son tung"',
    });
    expect(text.conditions[1]).toMatchObject({
      type: "text",
      text: "yeu",
      quoted: false,
    });
    const contain = parseEn('contain:"yeu em" -contain:live not_contain:demo');
    expect(contain.conditions.map((c) => c.canonical)).toEqual([
      'contain:"yeu em"',
      "-contain:live",
      "-contain:demo",
    ]);
    expect(parseVi("chua:yeu").conditions[0]?.canonical).toBe("contain:yeu");
  });

  it("parses resolution and codec", () => {
    expect(parseEn("resolution:1080p").conditions[0]?.canonical).toBe(
      "resolution:1080p",
    );
    expect(parseEn("resolution:4k").conditions[0]?.canonical).toBe(
      "resolution:2160p",
    );
    expect(parseEn("resolution:1920x1080").conditions[0]?.canonical).toBe(
      "resolution:1920x1080",
    );
    expect(parseVi("dophangiai:720p|4k").conditions[0]?.canonical).toBe(
      "resolution:720p|2160p",
    );
    expect(parseEn("resolution:potato").errors[0]?.code).toBe("INVALID_VALUE");
    expect(parseEn("codec:HEVC").conditions[0]?.canonical).toBe("codec:hevc");
    expect(parseEn("recent:7").conditions[0]).toMatchObject({
      constraint: { type: "recentAge" },
      canonical: "recent:7",
    });
    expect(parseVi("gannay:7").conditions[0]?.canonical).toBe("recent:7");
    expect(parseEn("recent:2026-01-01").conditions[0]).toMatchObject({
      constraint: { type: "date" },
      canonical: "recent:2026-01-01",
    });
  });

  it("keeps valid conditions when a later condition is invalid", () => {
    const parsed = parseEn("type:flac nope:1 size:10mb");
    expect(parsed.conditions.map((c) => c.canonical)).toEqual([
      "type:flac",
      "size:10485760",
    ]);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toMatchObject({
      code: "UNKNOWN_FIELD",
      raw: "nope:1",
    });
  });

  it("reports missing values and stray comparison tokens", () => {
    expect(parseEn("type:").errors[0]?.code).toBe("MISSING_VALUE");
    expect(parseEn("<100mb").errors[0]?.code).toBe("MISSING_FIELD");
    expect(parseEn("missing:").errors[0]?.code).toBe("MISSING_VALUE");
    expect(parseEn("contain:").errors[0]?.code).toBe("MISSING_VALUE");
  });
});

describe("error spans mark only the wrong part (P7 owner feedback)", () => {
  function marked(input: string, language: "en" | "vi" = "en"): string[] {
    return parseFilter(input, { language }).errors.map((error) =>
      input.slice(error.start, error.end),
    );
  }

  it("marks only the wrong value part for invalid values", () => {
    const size = parseEn("size:300m");
    expect(size.errors).toHaveLength(1);
    expect(size.errors[0]).toMatchObject({
      raw: "size:300m",
      start: 5,
      end: 9,
      replaceStart: 0,
      replaceEnd: 9,
      suggestion: "duration:300m",
    });
    expect(marked("size:300m")).toEqual(["300m"]);
    expect(marked("type:50mb")).toEqual(["50mb"]);
    expect(marked("-type:50mb")).toEqual(["50mb"]);
  });

  it("marks only the wrong field part for field typos, diacritics and missing target", () => {
    expect(marked("siz:10mb")).toEqual(["siz"]);
    expect(marked("-siz:10mb")).toEqual(["siz"]);
    expect(marked("loại:flac", "vi")).toEqual(["loại"]);
    expect(marked("missing:bogus")).toEqual(["bogus"]);
  });

  it("marks only the offending date component or reversed component range", () => {
    expect(marked("modified:32/01/2026")).toEqual(["32"]);
    expect(marked("modified:01/13/2026")).toEqual(["13"]);
    expect(marked("modified:29/02/2025")).toEqual(["29"]);
    expect(marked("modified:2026-13-01")).toEqual(["13"]);
    expect(marked("modified:2026-02-30")).toEqual(["30"]);
    expect(marked("modified:09-01/03/2026")).toEqual(["09-01"]);
    expect(marked("added:after:32/01/2026")).toEqual(["32"]);
    expect(marked("after:32/01/2026")).toEqual(["32"]);
  });

  it("marks the offending value/condition segment for contradictions", () => {
    expect(marked("size:>100mb <10mb")).toEqual([">100mb", "<10mb"]);
    expect(marked("watched:true watched:false")).toEqual(["true", "false"]);
    expect(marked("after:2026-02-01 before:2026-01-01")).toEqual([
      "2026-02-01",
      "2026-01-01",
    ]);
  });

  it("marks each wrong part for multiple errors and keeps full-token replacement spans", () => {
    expect(marked("type:50mb size:flac")).toEqual(["50mb", "flac"]);
    const input = "type:50mb";
    const error = parseEn(input).errors[0];
    if (error === undefined) throw new Error("expected error");
    expect(input.slice(error.replaceStart, error.replaceEnd)).toBe("type:50mb");
  });
});

describe("chips and span helpers", () => {
  it("serializes committed chips and preserves the trailing pending token", () => {
    const state = parseFilterChips("type:flac size:>10mb si", EN);
    expect(state.pendingText).toBe("si");
    expect(state.chips.map((c) => c.text)).toEqual([
      "type:flac",
      "size:>10485760",
    ]);
    expect(state.errors).toHaveLength(0);
    expect(serializeChips(state.chips, state.pendingText)).toBe(
      "type:flac size:>10485760 si",
    );
  });

  it("commits the trailing token when input ends with whitespace", () => {
    const input = "type:flac size:>10mb ";
    const state = parseFilterChips(input, EN);
    expect(state.pendingText).toBe("");
    expect(state.chips).toHaveLength(2);
    const parsed = parseFilter(input, EN);
    expect(parsed.incompleteToken).toBeNull();
    expect(parseFilter("type:flac", EN).incompleteToken).toMatchObject({
      raw: "type:flac",
    });
  });

  it("keeps invalid chips with their error and round-trips", () => {
    const state = parseFilterChips("bad:x ", EN);
    expect(state.chips).toHaveLength(1);
    expect(state.chips[0]).toMatchObject({ text: "bad:x", condition: null });
    expect(state.chips[0]?.error?.code).toBe("UNKNOWN_FIELD");
    expect(serializeChips(state.chips)).toBe("bad:x");
  });

  it("supports removing and editing chips then re-parsing", () => {
    const state = parseFilterChips("type:flac size:>10mb ", EN);
    const first = state.chips[0];
    const second = state.chips[1];
    if (first === undefined || second === undefined) throw new Error("chips");
    const edited = editChip(state.chips, first.id, "type:mp3", EN);
    expect(edited[0]?.text).toBe("type:mp3");
    expect(edited[0]?.condition?.canonical).toBe("type:mp3");
    const removed = removeChip(edited, second.id);
    const serialized = serializeChips(removed);
    expect(serialized).toBe("type:mp3");
    expect(parseFilter(serialized, EN).conditions[0]?.canonical).toBe(
      "type:mp3",
    );
  });

  it("builds chips from conditions and replaces spans on suggestion acceptance", () => {
    const parsed = parseEn("type:flac size:>10mb");
    const chips = chipsFromConditions(parsed.conditions);
    expect(chips.map((c) => c.text)).toEqual(["type:flac", "size:>10485760"]);
    expect(replaceSpan("lo", 0, 2, "loai:")).toEqual({
      value: "loai:",
      cursorPos: 5,
    });
    const suggestion = getSuggestions("lo", 2, VI);
    const first = suggestion.suggestions[0];
    expect(first?.text).toBe("loai:");
    if (first === undefined) throw new Error("expected suggestion");
    expect(applySuggestion("lo", suggestion, first)).toEqual({
      value: "loai:",
      cursorPos: 5,
    });
  });
});

describe("suggestions and did-you-mean", () => {
  it("completes field prefixes with language-preferred aliases", () => {
    const vi = getSuggestions("lo", 2, VI);
    expect(vi.suggestions.length).toBeGreaterThan(0);
    expect(vi.suggestions[0]).toMatchObject({
      kind: "field",
      text: "loai:",
      order: 0,
    });
    const en = getSuggestions("lo", 2, EN);
    expect(en.suggestions.some((s) => s.text === "loai:")).toBe(false);
    const siz = getSuggestions("siz", 3, EN);
    expect(siz.suggestions.map((s) => s.text)).toContain("size:");
    expect(siz.replaceStart).toBe(0);
    expect(siz.replaceEnd).toBe(3);
  });

  it("suggests operators for numeric and date fields", () => {
    const ops = getSuggestions("size:", 5, EN);
    expect(ops.suggestions.length).toBeGreaterThan(0);
    expect(ops.suggestions.every((s) => s.kind === "operator")).toBe(true);
    expect(ops.suggestions.map((s) => s.text)).toContain(">=");
    const partial = getSuggestions("size:>", 6, EN);
    expect(partial.suggestions.map((s) => s.text)).toEqual([">=", ">"]);
    const date = getSuggestions("modified:", 9, EN);
    expect(date.suggestions.map((s) => s.text)).toContain("<=");
  });

  it("completes enum/boolean values and available library values with counts", () => {
    const flac = getSuggestions("type:fl", 7, EN);
    expect(flac.suggestions.map((s) => s.text)).toContain("flac");
    expect(flac.replaceStart).toBe(5);
    const booleans = getSuggestions("watched:", 8, VI);
    expect(booleans.suggestions.map((s) => s.text)).toEqual([
      "true",
      "false",
      "unknown",
    ]);
    const artists = getSuggestions("artist:so", 9, {
      language: "en",
      availableValues: {
        artist: [
          { value: "Son Tung", count: 5 },
          { value: "Son", count: 2 },
          { value: "Sontay", count: 9 },
        ],
      },
    });
    expect(artists.suggestions.map((s) => s.text)).toEqual([
      "Sontay",
      "Son Tung",
      "Son",
    ]);
    expect(artists.suggestions.map((s) => s.count)).toEqual([9, 5, 2]);
    // Prefix after an existing OR value only replaces that segment.
    const orSegment = getSuggestions("type:mp3|fl", 11, EN);
    expect(orSegment.replaceStart).toBe(9);
    expect(orSegment.suggestions.map((s) => s.text)).toContain("flac");
  });

  it("did-you-mean corrects near-miss field aliases and values", () => {
    const field = getSuggestions("loaj:fl", 7, VI);
    expect(field.suggestions[0]).toMatchObject({
      kind: "correction",
      text: "loai:",
    });
    expect(field.replaceStart).toBe(0);
    expect(field.replaceEnd).toBe(5);
    const firstField = field.suggestions[0];
    if (firstField === undefined) throw new Error("expected field suggestion");
    expect(applySuggestion("loaj:fl", field, firstField)).toEqual({
      value: "loai:fl",
      cursorPos: 5,
    });
    const value = getSuggestions("type:flc", 8, EN);
    expect(value.suggestions[0]).toMatchObject({
      kind: "correction",
      text: "flac",
    });
  });

  it("completes missing: target fields", () => {
    const res = getSuggestions("missing:co", 10, EN);
    expect(res.suggestions.map((s) => s.text)).toContain("cover");
    expect(res.replaceStart).toBe(8);
  });

  it("returns deterministic ordering on repeated calls", () => {
    const options = {
      language: "vi" as const,
      availableValues: {
        artist: [
          { value: "B", count: 1 },
          { value: "A", count: 1 },
        ],
      },
    };
    const a = getSuggestions("artist:", 7, options);
    const b = getSuggestions("artist:", 7, options);
    expect(a).toEqual(b);
    expect(a.suggestions.map((s) => s.text)).toEqual(["A", "B"]);
  });

  it("returns empty suggestions when cursor is outside a token", () => {
    expect(getSuggestions("type:flac ", 10, EN).suggestions).toEqual([]);
  });
});
