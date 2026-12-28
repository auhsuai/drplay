// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { RootSourceTypePicker } from "./RootSourceTypePicker";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("RootSourceTypePicker hidden HHPanda option", () => {
  it("never offers HHPanda in the manual add-root picker", () => {
    render(
      <RootSourceTypePicker
        availability={{ google: true, telegram: true, shared: true }}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("source-type-card-hhpanda")).toBeNull();
    expect(document.querySelector('[data-source="hhpanda"]')).toBeNull();
    expect(screen.getAllByTestId(/^source-type-card-/)).toHaveLength(3);
  });
});
