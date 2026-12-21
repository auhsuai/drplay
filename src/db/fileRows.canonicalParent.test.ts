import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { canonicalParent } from "./fileRows";

describe("canonicalParent", () => {
  it("prefers parents[0] of the response as the single source of truth", () => {
    expect(canonicalParent(["folder-Y", "other"])).toBe("folder-Y");
  });

  it("returns undefined when parents is undefined (no root fallback)", () => {
    expect(canonicalParent(undefined)).toBeUndefined();
  });

  it("returns undefined when parents is an empty array (no root fallback)", () => {
    expect(canonicalParent([])).toBeUndefined();
  });

  it("returns a non-empty parent unchanged", () => {
    expect(canonicalParent(["abc"])).toBe("abc");
  });

  it("returns undefined when parents[0] is an empty string", () => {
    expect(canonicalParent([""])).toBeUndefined();
  });

  it("returns undefined when parents[0] is whitespace only", () => {
    expect(canonicalParent(["   "])).toBeUndefined();
  });
});
