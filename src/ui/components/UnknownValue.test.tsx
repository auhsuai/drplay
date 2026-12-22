// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { UnknownValue } from "./UnknownValue";
import {
  formatUnknownValue,
  isUnknownValueDisplay,
  UNKNOWN_VALUE_DASH,
} from "../../utils/unknownValue";

afterEach(() => {
  cleanup();
});

describe("UnknownValue display helper", () => {
  it("formats missing, blank and malformed values as an em dash", () => {
    expect(formatUnknownValue(undefined)).toBe(UNKNOWN_VALUE_DASH);
    expect(formatUnknownValue(null)).toBe(UNKNOWN_VALUE_DASH);
    expect(formatUnknownValue("")).toBe(UNKNOWN_VALUE_DASH);
    expect(formatUnknownValue("   ")).toBe(UNKNOWN_VALUE_DASH);
    expect(formatUnknownValue(Number.NaN)).toBe(UNKNOWN_VALUE_DASH);
    expect(isUnknownValueDisplay(0)).toBe(false);
    expect(formatUnknownValue(0)).toBe("0");
    expect(formatUnknownValue("  known  ")).toBe("known");
  });

  it("renders unknown values as a muted em dash and known values with their color", () => {
    const { rerender } = render(
      <UnknownValue
        value={undefined}
        className="w-16 text-xs"
        knownClassName="text-gray-500"
      />,
    );
    const unknown = screen.getByTestId("unknown-value");
    expect(unknown.textContent).toBe(UNKNOWN_VALUE_DASH);
    expect(unknown.getAttribute("data-unknown")).toBe("true");
    expect(unknown.className).toContain("text-gray-400");
    expect(unknown.className).toContain("w-16");

    rerender(
      <UnknownValue
        value="5 MB"
        className="w-16 text-xs"
        knownClassName="text-gray-500"
      />,
    );
    const known = screen.getByTestId("unknown-value");
    expect(known.textContent).toBe("5 MB");
    expect(known.getAttribute("data-unknown")).toBeNull();
    expect(known.className).toContain("text-gray-500");
    expect(known.className).not.toContain("text-gray-400");
  });
});
