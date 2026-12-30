import { describe, expect, it } from "vitest";
import en from "../locales/en/translation.json";
import vi from "../locales/vi/translation.json";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [prefix];
  }
  const record = value as Record<string, unknown>;
  return Object.keys(record)
    .sort()
    .flatMap((key) =>
      flattenKeys(record[key], prefix === "" ? key : `${prefix}.${key}`),
    );
}

describe("sports i18n parity", () => {
  it("has the same sports keys in en and vi", () => {
    const enKeys = flattenKeys(en.sports, "sports");
    const viKeys = flattenKeys(vi.sports, "sports");
    expect(enKeys.length).toBeGreaterThan(0);
    expect(enKeys).toEqual(viKeys);
    expect(enKeys).toContain("sports.halftime_transition");
    expect(enKeys).toContain("sports.halftime_enter");
    expect(enKeys).toContain("sports.status.halftime");
    expect(enKeys).toContain("sports.status.penalties");
    expect(enKeys).toContain("sports.status.waiting");
    expect(enKeys).not.toContain("sports.status.finished");
    expect(enKeys).toEqual(
      expect.arrayContaining([
        "sports.led.green",
        "sports.led.orange",
        "sports.led.red",
        "sports.sort.name",
        "sports.sort.league",
        "sports.sort.time",
      ]),
    );
  });

  it("has non-empty strings for every sports key and drive.source_sports", () => {
    const values = (
      obj: Record<string, unknown>,
      prefix = "",
    ): [string, unknown][] =>
      Object.entries(obj).flatMap(([key, value]): [string, unknown][] => {
        const path = prefix === "" ? key : `${prefix}.${key}`;
        return typeof value === "object" && value !== null
          ? values(value as Record<string, unknown>, path)
          : [[path, value]];
      });
    for (const locale of [en, vi]) {
      const entries = values(locale.sports);
      expect(entries.length).toBeGreaterThan(0);
      for (const [, value] of entries) {
        expect(typeof value).toBe("string");
        expect(String(value).trim()).not.toBe("");
      }
      expect(locale.drive.source_sports.trim()).not.toBe("");
      expect(locale.drive.source_hhpanda).toBe(
        locale === en ? "Video source 1" : "Nguồn video 1",
      );
      expect(locale.drive.source_sieutamphim).toBe(
        locale === en ? "Video source 2" : "Nguồn video 2",
      );
    }
  });
});
