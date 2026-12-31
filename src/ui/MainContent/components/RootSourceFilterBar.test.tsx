// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import type { RootSource } from "../../../utils/rootFolders";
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

describe("RootSourceFilterBar labels", () => {
  it("uses brand display names for hidden video sources", () => {
    const availableSources: RootSource[] = [
      "hhpanda",
      "sieutamphim",
      "source3",
    ];
    render(
      <RootSourceFilterBar
        selectedSources={[]}
        availableSources={availableSources}
        onToggleSource={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "HHPanda" }).getAttribute("title"),
    ).toBe("HHPanda");
    expect(
      screen.getByRole("button", { name: "SieuTamPhim" }).getAttribute("title"),
    ).toBe("SieuTamPhim");
    expect(
      screen.getByRole("button", { name: "Rophim" }).getAttribute("title"),
    ).toBe("Rophim");
  });
});
