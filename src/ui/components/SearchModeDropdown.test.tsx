// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  within,
} from "@testing-library/react";
import {
  SearchModeDropdown,
  SEARCH_MODE_LABEL_KEY,
  SearchModeIcon,
  SearchFoldersIcon,
} from "./SearchModeDropdown";
import type { SearchMode } from "../../hooks/useDriveSearch";
import en from "../../locales/en/translation.json";

// Shared search-mode control contract: both the main toolbar search and the
// Move dialog search box render THIS component, so its rows, labels, icons,
// callback and accessible name must stay pinned independently of either host.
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
    useTranslation: () => ({
      t: (key: string, defaultValue?: string) =>
        resolveKey(key) ?? defaultValue ?? key,
    }),
  };
});

const MODE_LABELS = {
  global: en.search.mode_global,
  recursive: en.search.mode_recursive,
  folder: en.search.mode_folder,
} as const;

function getOpenMenu(): HTMLElement {
  const trigger = document.querySelector('[aria-expanded="true"]');
  expect(trigger).not.toBeNull();
  const menu = trigger?.nextElementSibling;
  expect(menu).toBeTruthy();
  return menu as HTMLElement;
}

describe("SearchModeDropdown (shared)", () => {
  afterEach(() => {
    cleanup();
  });

  it("exports the exhaustive label key map for all three modes", () => {
    expect(SEARCH_MODE_LABEL_KEY).toEqual({
      global: "search.mode_global",
      recursive: "search.mode_recursive",
      folder: "search.mode_folder",
    } satisfies Record<SearchMode, string>);
  });

  it("renders icon-only trigger by default with aria label = CURRENT mode label", () => {
    render(
      <SearchModeDropdown searchMode="global" onSelectSearchMode={vi.fn()} />,
    );

    const trigger = screen.getByRole("button", { name: MODE_LABELS.global });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent?.trim()).toBe("");
    expect(document.querySelector(".lucide-globe")).not.toBeNull();
  });

  it("opening lists global → recursive → folder with full labels and current row checked", () => {
    render(
      <SearchModeDropdown
        searchMode="recursive"
        onSelectSearchMode={vi.fn()}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: MODE_LABELS.recursive }),
    );
    const menu = getOpenMenu();
    const rows = within(menu).getAllByRole("button");

    expect(rows.map((row) => row.textContent?.trim())).toEqual([
      MODE_LABELS.global,
      MODE_LABELS.recursive,
      MODE_LABELS.folder,
    ]);
    expect(rows[1]?.querySelector(".lucide-check")).not.toBeNull();
    expect(rows[0]?.querySelector(".lucide-check")).toBeNull();
    expect(rows[2]?.querySelector(".lucide-check")).toBeNull();
  });

  it("selecting a mode reports the narrowed SearchMode once and closes the menu", () => {
    const onSelectSearchMode = vi.fn();
    render(
      <SearchModeDropdown
        searchMode="global"
        onSelectSearchMode={onSelectSearchMode}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: MODE_LABELS.global }));
    fireEvent.click(
      within(getOpenMenu()).getByRole("button", { name: MODE_LABELS.folder }),
    );

    expect(onSelectSearchMode).toHaveBeenCalledTimes(1);
    expect(onSelectSearchMode).toHaveBeenCalledWith("folder");
    expect(
      screen.queryByRole("button", { name: MODE_LABELS.folder }),
    ).toBeNull();
  });

  it("forwards onOpenChange when the menu opens and closes (host Escape/Backspace guard)", () => {
    const onOpenChange = vi.fn();
    render(
      <SearchModeDropdown
        searchMode="global"
        onSelectSearchMode={vi.fn()}
        onOpenChange={onOpenChange}
      />,
    );

    const trigger = screen.getByRole("button", { name: MODE_LABELS.global });
    fireEvent.click(trigger);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("applies caller class overrides on root/trigger/menu without changing props contract", () => {
    render(
      <SearchModeDropdown
        searchMode="folder"
        onSelectSearchMode={vi.fn()}
        rootClassName="root-custom"
        triggerClassName="trigger-custom"
        menuClassName="menu-custom"
      />,
    );

    const trigger = screen.getByRole("button", { name: MODE_LABELS.folder });
    expect(trigger.parentElement?.className).toBe("root-custom");
    expect(trigger.className).toContain("trigger-custom");
    fireEvent.click(trigger);
    expect(getOpenMenu().className).toBe("menu-custom");
  });

  it("SearchModeIcon renders distinct icons per mode; SearchFoldersIcon keeps the Tabler artwork", () => {
    const { container, rerender } = render(<SearchModeIcon mode="global" />);
    expect(container.querySelector(".lucide-globe")).not.toBeNull();

    rerender(<SearchModeIcon mode="recursive" />);
    expect(
      container.querySelector('svg:not([class*="lucide"])'),
    ).not.toBeNull();

    rerender(<SearchModeIcon mode="folder" />);
    expect(container.querySelector(".lucide-folder")).not.toBeNull();

    const { container: foldersContainer } = render(
      <SearchFoldersIcon className="w-4 h-4" />,
    );
    const svg = foldersContainer.querySelector("svg");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });
});
