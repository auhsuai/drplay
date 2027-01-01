// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import type { RootSourceCategory } from "../../../utils/rootFolders";
import { RootSourceFilterBar } from "./RootSourceFilterBar";

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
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
    useTranslation: () => ({ t: (key: string) => resolveKey(key) ?? key }),
  };
});

afterEach(() => {
  cleanup();
});

const NO_COUNTS: Record<RootSourceCategory, number> = {
  google: 0,
  telegram: 0,
  link: 0,
  sports: 0,
};

describe("RootSourceFilterBar categories", () => {
  it("renders one Link button with the link root count instead of brand buttons", () => {
    render(
      <RootSourceFilterBar
        selectedCategories={[]}
        availableCategories={["link"]}
        categoryCounts={{ ...NO_COUNTS, link: 3 }}
        onToggleCategory={vi.fn()}
      />,
    );
    const link = screen.getByRole("button", { name: "Link (3)" });
    expect(link.getAttribute("title")).toBe("Link (3)");
    expect(link.getAttribute("data-testid")).toBe("root-source-filter-link");
    expect(screen.queryByTestId("root-source-filter-hhpanda")).toBeNull();
    expect(screen.queryByTestId("root-source-filter-sieutamphim")).toBeNull();
    expect(screen.queryByTestId("root-source-filter-source3")).toBeNull();
  });

  it("renders Google for a shared-only root list", () => {
    render(
      <RootSourceFilterBar
        selectedCategories={[]}
        availableCategories={["google"]}
        categoryCounts={{ ...NO_COUNTS, google: 1 }}
        onToggleCategory={vi.fn()}
      />,
    );
    const google = screen.getByTestId("root-source-filter-google");
    expect(google.getAttribute("aria-label")).toBe("Google");
    expect(google.getAttribute("title")).toBe("Google");
  });
});
