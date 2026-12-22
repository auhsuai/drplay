import { describe, expect, it } from "vitest";
import { analyzeConditionsOnlyInput } from "./editor";

const EN = "en" as const;
const VI = "vi" as const;

describe("conditions-only filter editor helpers", () => {
  it("separates valid structured conditions from ignored free text and invalid tokens", () => {
    const analyzed = analyzeConditionsOnlyInput(
      "hello type:flac bogus:1 size:10mb",
      EN,
    );
    expect(analyzed.conditionsText).toBe("type:flac size:10485760");
    expect(analyzed.ignoredText).toBe("hello");
    expect(analyzed.errors.map((error) => error.code)).toEqual([
      "UNKNOWN_FIELD",
    ]);

    const plain = analyzeConditionsOnlyInput("hello world", EN);
    expect(plain.conditions).toHaveLength(0);
    expect(plain.conditionsText).toBe("");
    expect(plain.errors).toHaveLength(0);
    expect(plain.ignoredText).toBe("hello world");
  });

  it("extracts canonical conditions only from a mixed query, including vi aliases", () => {
    expect(
      analyzeConditionsOnlyInput("hello type:flac", EN).conditionsText,
    ).toBe("type:flac");
    expect(
      analyzeConditionsOnlyInput("loai:flac dungluong:>50mb", VI)
        .conditionsText,
    ).toBe("type:flac size:>52428800");
    expect(analyzeConditionsOnlyInput("loai:flac", EN).conditionsText).toBe("");
    expect(analyzeConditionsOnlyInput("hello only", EN).conditionsText).toBe(
      "",
    );
  });

  it("never commits plain text as a condition and round-trips canonical conditions", () => {
    const analyzed = analyzeConditionsOnlyInput("loai:flac", VI);
    expect(analyzed.conditionsText).toBe("type:flac");
    const roundTrip = analyzeConditionsOnlyInput(analyzed.conditionsText, VI);
    expect(roundTrip.conditionsText).toBe(analyzed.conditionsText);

    expect(analyzeConditionsOnlyInput("search words", EN).conditionsText).toBe(
      "",
    );
  });
});
