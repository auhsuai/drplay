import { describe, expect, it } from "vitest";
import { parseFilter } from ".";
import {
  applyErrorSuggestion,
  commitEditorInput,
  serializeEditorQuery,
  splitEditorQuery,
} from "./editor";

const EN = "en" as const;
const VI = "vi" as const;

describe("filter editor query splitting", () => {
  it("turns ONLY complete valid structured conditions into chips and keeps free text in the input", () => {
    const state = splitEditorQuery("alpha type:flac size:>10mb ", EN);
    expect(state.chips.map((chip) => chip.text)).toEqual([
      "type:flac",
      "size:>10485760",
    ]);
    expect(state.inputText).toBe("alpha");
    expect(state.errors).toHaveLength(0);

    const freeText = splitEditorQuery("type:flac alpha ", EN);
    expect(freeText.chips.map((chip) => chip.text)).toEqual(["type:flac"]);
    expect(freeText.inputText).toBe("alpha ");
  });

  it("does not chip a trailing condition until it is committed by whitespace", () => {
    const pending = splitEditorQuery("type:flac", EN);
    expect(pending.chips).toHaveLength(0);
    expect(pending.inputText).toBe("type:flac");
    expect(pending.errors).toHaveLength(0);

    const committed = splitEditorQuery("type:flac ", EN);
    expect(committed.chips.map((chip) => chip.text)).toEqual(["type:flac"]);
    expect(committed.inputText).toBe("");
  });

  it("canonicalizes vi aliases and round-trips dates, numeric, ranges and negation", () => {
    const vi = splitEditorQuery(
      "loai:flac dungluong:>50mb sau:2026-01-01 ",
      VI,
    );
    expect(vi.chips.map((chip) => chip.text)).toEqual([
      "type:flac",
      "size:>52428800",
      "modified:>=2026-01-01",
    ]);
    expect(vi.errors).toHaveLength(0);

    const query = serializeEditorQuery(vi.chips, vi.inputText);
    expect(query).toBe("type:flac size:>52428800 modified:>=2026-01-01 ");
    const reparsed = parseFilter(query, { language: VI });
    expect(reparsed.errors).toHaveLength(0);
    expect(reparsed.conditions.map((condition) => condition.canonical)).toEqual(
      vi.chips.map((chip) => chip.text),
    );
    const roundTrip = splitEditorQuery(query, VI);
    expect(roundTrip.chips.map((chip) => chip.text)).toEqual(
      vi.chips.map((chip) => chip.text),
    );
    expect(roundTrip.inputText).toBe("");

    const otherQuery = "type:mp3|flac -watched:true modified:01-30/12/2026 ";
    const other = splitEditorQuery(otherQuery, EN);
    expect(other.errors).toHaveLength(0);
    expect(other.chips.map((chip) => chip.text)).toEqual([
      "type:mp3|flac",
      "-watched:true",
      "modified:01-30/12/2026",
    ]);
    const reparsedOther = parseFilter(otherQuery, { language: EN });
    expect(
      reparsedOther.conditions.map((condition) => condition.canonical),
    ).toEqual(other.chips.map((chip) => chip.text));
  });

  it("never silently drops invalid tokens and reports per-condition errors with spans", () => {
    const state = splitEditorQuery("type:flac type:50mb size:flac ", EN);
    expect(state.chips.map((chip) => chip.text)).toEqual(["type:flac"]);
    expect(state.inputText).toBe("type:50mb size:flac ");
    expect(state.errors.map((error) => error.suggestion)).toEqual([
      "size:50mb",
      "type:flac",
    ]);
    expect(
      state.errors.map((error) =>
        state.inputText.slice(error.start, error.end),
      ),
    ).toEqual(["50mb", "flac"]);
  });

  it("treats contradictory conditions as editable input errors, not chips", () => {
    const state = splitEditorQuery("size:>100mb <10mb type:flac ", EN);
    expect(state.chips.map((chip) => chip.text)).toEqual(["type:flac"]);
    expect(state.inputText).toBe("size:>100mb <10mb");
    expect(state.errors.map((error) => error.code)).toEqual([
      "CONTRADICTION",
      "CONTRADICTION",
    ]);
    expect(
      state.errors.map((error) =>
        state.inputText.slice(error.start, error.end),
      ),
    ).toEqual([">100mb", "<10mb"]);
  });
});

describe("filter editor commit/edit helpers", () => {
  it("forces a complete trailing condition into a chip on Tab without touching free text", () => {
    const committed = commitEditorInput([], "type:flac", EN);
    expect(committed.chips.map((chip) => chip.text)).toEqual(["type:flac"]);
    expect(committed.inputText).toBe("");

    const mixed = splitEditorQuery("type:flac ", EN);
    const withSecond = commitEditorInput(mixed.chips, "size:10mb", EN);
    expect(withSecond.chips.map((chip) => chip.text)).toEqual([
      "type:flac",
      "size:10485760",
    ]);
    expect(withSecond.inputText).toBe("");

    const free = commitEditorInput([], "alpha", EN);
    expect(free.chips).toHaveLength(0);
    expect(free.inputText).toBe("alpha");

    const invalid = commitEditorInput([], "type:", EN);
    expect(invalid.chips).toHaveLength(0);
    expect(invalid.inputText).toBe("type:");
  });

  it("serializes chips with a trailing space only when there is no pending input", () => {
    const state = splitEditorQuery("type:flac ", EN);
    expect(serializeEditorQuery(state.chips, "")).toBe("type:flac ");
    expect(serializeEditorQuery(state.chips, "alpha ")).toBe(
      "type:flac alpha ",
    );
    expect(serializeEditorQuery([], "alpha")).toBe("alpha");
    expect(serializeEditorQuery([], "")).toBe("");
  });

  it("applies a did-you-mean suggestion over the wrong span and lands in the value part", () => {
    const state = splitEditorQuery("siz:10mb", EN);
    const error = state.errors[0];
    expect(error?.suggestion).toBe("size:10mb");
    if (error === undefined) throw new Error("expected error");
    expect(applyErrorSuggestion("siz:10mb", error)).toEqual({
      value: "size:10mb",
      cursorPos: 5,
    });

    const dateState = splitEditorQuery("modified:32/01/2026 ", EN);
    const dateError = dateState.errors[0];
    if (dateError === undefined) throw new Error("expected date error");
    expect(dateError.suggestion).not.toBeNull();
    const fixed = applyErrorSuggestion(dateState.inputText, dateError);
    if (fixed === null) throw new Error("expected fixed date");
    expect(fixed.value.startsWith("modified:")).toBe(true);
    expect(fixed.cursorPos).toBe("modified:".length);
  });
});
