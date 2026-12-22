import { describe, expect, it } from "vitest";
import { applySuggestion, getSuggestions, MAX_SUGGESTIONS } from "./suggest";
import type { AvailableValuesMap } from "./types";

const EN = { language: "en" as const };
const VI = { language: "vi" as const };

function artistOptions(availableValues: AvailableValuesMap) {
  return { language: "en" as const, availableValues };
}

describe("local filter suggestions (fast in-memory list)", () => {
  it("matches prefix and substring against only the current token and highlights the match", () => {
    const options = artistOptions({
      artist: [
        { value: "Radiohead", count: 3 },
        { value: "Coldplay", count: 5 },
        { value: "Radio Moscow", count: 1 },
        { value: "My Radio Band", count: 2 },
      ],
    });
    const prefix = getSuggestions(
      "artist:radio",
      "artist:radio".length,
      options,
    );
    expect(prefix.suggestions.map((s) => s.text)).toEqual([
      "Radiohead",
      "Radio Moscow",
      "My Radio Band",
    ]);
    expect(prefix.suggestions.map((s) => s.highlight)).toEqual([
      { start: 0, end: 5 },
      { start: 0, end: 5 },
      { start: 3, end: 8 },
    ]);

    const substring = getSuggestions(
      "artist:head",
      "artist:head".length,
      options,
    );
    expect(substring.suggestions[0]).toMatchObject({
      kind: "value",
      text: "Radiohead",
      highlight: { start: 5, end: 9 },
    });

    const otherToken = getSuggestions(
      "artist:radio album:col",
      "artist:radio album:col".length,
      artistOptions({
        artist: [{ value: "Radiohead", count: 3 }],
        album: [{ value: "Coldplay Album", count: 1 }],
      }),
    );
    expect(otherToken.suggestions.map((s) => s.text)).toEqual([
      "Coldplay Album",
    ]);
    expect(otherToken.replaceStart).toBe("artist:radio album:".length);
    expect(otherToken.suggestions[0]).toMatchObject({
      kind: "value",
      highlight: { start: 0, end: 3 },
    });
  });

  it("caps suggestions at MAX_SUGGESTIONS (10) while preserving precomputed counts and ranking", () => {
    const artists = Array.from({ length: 60 }, (_, index) => ({
      value: `Artist ${String(index).padStart(2, "0")}`,
      count: 100 - index,
    }));
    const options = artistOptions({ artist: artists });
    const result = getSuggestions("artist:", "artist:".length, options);
    expect(MAX_SUGGESTIONS).toBe(10);
    expect(result.suggestions).toHaveLength(10);
    expect(result.suggestions.map((s) => s.count)).toEqual([
      100, 99, 98, 97, 96, 95, 94, 93, 92, 91,
    ]);
    expect(result.suggestions[0]?.highlight).toBeUndefined();
    // Same snapshot object => same cached entries and deterministic output.
    expect(getSuggestions("artist:", "artist:".length, options)).toEqual(
      result,
    );

    const known = getSuggestions("type:", 5, EN);
    expect(known.suggestions).toHaveLength(10);
    expect(known.suggestions[0]?.text).toBe("audio");
  });

  it("offers a localized selectable unknown group that inserts the canonical token", () => {
    const available: AvailableValuesMap = {
      artist: [
        { value: "Artist A", count: 2 },
        { value: "unknown", count: 5 },
      ],
      size: [{ value: "unknown", count: 3 }],
    };
    const en = getSuggestions("artist:", "artist:".length, {
      language: "en",
      availableValues: available,
    });
    expect(en.suggestions[0]).toMatchObject({
      kind: "value",
      text: "unknown",
      label: "Unknown",
      count: 5,
    });
    const enSuggestion = en.suggestions[0];
    if (enSuggestion === undefined) throw new Error("expected suggestion");
    expect(applySuggestion("artist:", en, enSuggestion).value).toBe(
      "artist:unknown",
    );

    const vi = getSuggestions("artist:", "artist:".length, {
      language: "vi",
      availableValues: available,
    });
    expect(vi.suggestions[0]).toMatchObject({
      kind: "value",
      text: "unknown",
      label: "Chưa rõ",
      count: 5,
    });
    const viPartial = getSuggestions("artist:chua", "artist:chua".length, {
      language: "vi",
      availableValues: available,
    });
    expect(viPartial.suggestions.map((s) => s.text)).toContain("unknown");

    const numeric = getSuggestions("size:", "size:".length, {
      language: "en",
      availableValues: available,
    });
    expect(numeric.suggestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "value",
          text: "unknown",
          label: "Unknown",
          count: 3,
        }),
      ]),
    );
    const unknownNumeric = numeric.suggestions.find(
      (s) => s.text === "unknown",
    );
    if (unknownNumeric === undefined) throw new Error("expected unknown");
    expect(applySuggestion("size:", numeric, unknownNumeric).value).toBe(
      "size:unknown",
    );

    const ten = getSuggestions("artist:", "artist:".length, {
      language: "en",
      availableValues: {
        artist: [
          ...Array.from({ length: 12 }, (_, i) => ({
            value: `Artist ${String(i)}`,
            count: 20 - i,
          })),
          { value: "unknown", count: 99 },
        ],
      },
    });
    expect(ten.suggestions).toHaveLength(MAX_SUGGESTIONS);
    expect(ten.suggestions[0]?.text).toBe("unknown");
  });

  it("highlights the matched prefix for fields/operators and the corrected chars for typos", () => {
    const field = getSuggestions("siz", 3, EN);
    expect(field.suggestions[0]).toMatchObject({
      kind: "field",
      text: "size:",
      highlight: { start: 0, end: 3 },
    });
    const op = getSuggestions("size:>", 6, EN);
    expect(op.suggestions[0]).toMatchObject({
      kind: "operator",
      text: ">=",
      highlight: { start: 0, end: 1 },
    });
    const valueTypo = getSuggestions("type:flc", 8, EN);
    expect(valueTypo.suggestions[0]).toMatchObject({
      kind: "correction",
      text: "flac",
      highlight: { start: 2, end: 3 },
    });
    const fieldTypo = getSuggestions("loaj:fl", 7, VI);
    expect(fieldTypo.suggestions[0]).toMatchObject({
      kind: "correction",
      text: "loai:",
      highlight: { start: 3, end: 4 },
    });
  });

  it("keeps synchronous compute under 16ms per keystroke on a large library snapshot", () => {
    const artists = Array.from({ length: 4000 }, (_, index) => ({
      value: `Artist ${String(index).padStart(5, "0")} ${
        index % 3 === 0 ? "Radiohead Tribute" : "Band"
      }`,
      count: (index % 17) + 1,
    }));
    const options = artistOptions({ artist: artists });
    // Warm the precomputed snapshot cache once (DB load does this off-keystroke).
    getSuggestions("artist:", "artist:".length, options);

    const queries = [
      "artist:a",
      "artist:ar",
      "artist:art",
      "artist:arti",
      "artist:artist",
      "artist:artist ",
      "artist:radio",
    ];
    const samples: number[] = [];
    for (const query of queries) {
      const start = performance.now();
      const result = getSuggestions(query, query.length, options);
      samples.push(performance.now() - start);
      expect(result.suggestions.length).toBeLessThanOrEqual(MAX_SUGGESTIONS);
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
    const max = sorted[sorted.length - 1] ?? 0;
    console.log(
      `[suggest-perf] median=${median.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${max.toFixed(2)}ms`,
    );
    expect(median).toBeLessThan(16);
    expect(p95).toBeLessThan(32);
  });
});
