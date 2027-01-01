import { describe, expect, it } from "vitest";
import {
  cardStateClass,
  formatModifiedDate,
  formatSize,
} from "./songCardModel";
import {
  ACCENT_CARD_TINT,
  ACCENT_CARD_TINT_HOVER,
} from "../../hooks/useHighlightFlash";

describe("songCardModel", () => {
  it("cardStateClass follows flash > selected > playing > idle precedence", () => {
    expect(cardStateClass(true, true, true)).toBe(
      "bg-brand-primary/20 dark:bg-brand-primary/30 shadow-lg shadow-black/5",
    );
    expect(cardStateClass(false, true, true)).toBe(
      `${ACCENT_CARD_TINT} ${ACCENT_CARD_TINT_HOVER}`,
    );
    expect(cardStateClass(false, false, true)).toBe(
      "bg-gray-100 dark:bg-[#2a2b2f] shadow-sm",
    );
    expect(cardStateClass(false, false, false)).toBe(
      "bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f]",
    );
  });

  it("formatSize returns an em dash for missing/malformed sizes", () => {
    expect(formatSize(undefined)).toBe("—");
    expect(formatSize(Number.NaN)).toBe("—");
    expect(formatSize(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(1024)).toBe("1 KB");
  });

  it("formatModifiedDate returns an em dash for missing/malformed dates", () => {
    expect(formatModifiedDate(undefined)).toBe("—");
    expect(formatModifiedDate("")).toBe("—");
    expect(formatModifiedDate("not-a-date")).toBe("—");
    const expected = new Date("2025-01-02T12:00:00Z").toLocaleDateString(
      undefined,
      { day: "2-digit", month: "2-digit", year: "numeric" },
    );
    expect(formatModifiedDate("2025-01-02T12:00:00Z")).toBe(expected);
  });
});
