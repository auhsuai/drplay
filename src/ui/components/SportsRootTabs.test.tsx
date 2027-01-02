// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        acc =
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined;
      }
      return typeof acc === "string" ? acc : key;
    },
  }),
}));

import { SportsRootTabs } from "./SportsRootTabs";

afterEach(() => {
  cleanup();
});

describe("SportsRootTabs", () => {
  it("renders Matches and Recordings tabs and reports selection", () => {
    const onChange = vi.fn();
    render(<SportsRootTabs value="matches" onChange={onChange} />);
    expect(screen.getByRole("tablist")).toBeInTheDocument();
    const matches = screen.getByTestId("sports-tab-matches");
    const recordings = screen.getByTestId("sports-tab-recordings");
    expect(matches.textContent).toBe(en.sports.tabs.matches);
    expect(recordings.textContent).toBe(en.sports.tabs.recordings);
    expect(matches.getAttribute("aria-selected")).toBe("true");
    expect(recordings.getAttribute("aria-selected")).toBe("false");
    fireEvent.click(recordings);
    expect(onChange).toHaveBeenCalledWith("recordings");
  });
});
