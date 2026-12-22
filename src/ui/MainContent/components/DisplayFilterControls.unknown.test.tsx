// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DisplayFilterControls } from "./DisplayFilterControls";
import { readDisplayFilterQuery } from "../../../utils/displayFilter";
import en from "../../../locales/en/translation.json";
import viLocale from "../../../locales/vi/translation.json";

vi.mock("react-i18next", () => {
  const resolve = (resource: unknown, key: string): string | undefined => {
    let acc: unknown = resource;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      i18n: { language: "vi" },
      t: (key: string) => resolve(viLocale, key) ?? resolve(en, key) ?? key,
    }),
  };
});

describe("DisplayFilterControls unknown value group", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("shows the localized Chưa rõ label and inserts the canonical unknown token", () => {
    localStorage.clear();
    const { rerender } = render(
      <DisplayFilterControls
        language="vi"
        availableValues={{
          artist: [
            { value: "Known Artist", count: 2 },
            { value: "unknown", count: 5 },
          ],
        }}
      />,
    );
    const input = screen.getByTestId<HTMLInputElement>("display-filter-input");
    fireEvent.change(input, { target: { value: "artist:" } });

    const list = screen.getByTestId("display-filter-suggestions");
    const option = Array.from(list.querySelectorAll('[role="option"]')).find(
      (candidate) => candidate.textContent?.includes("Chưa rõ"),
    );
    expect(option).toBeDefined();
    fireEvent.click(option as Element);
    expect(readDisplayFilterQuery()).toBe("artist:unknown");

    rerender(
      <DisplayFilterControls
        language="en"
        availableValues={{
          artist: [{ value: "unknown", count: 5 }],
        }}
      />,
    );
    expect(input.value).toBe("artist:unknown");
  });
});
