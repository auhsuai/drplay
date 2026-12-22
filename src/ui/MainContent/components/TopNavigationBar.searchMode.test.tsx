// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  within,
} from "@testing-library/react";
import type React from "react";
import { TopNavigationBar } from "./TopNavigationBar";
import type { SearchMode } from "../../../hooks/useDriveSearch";
import en from "../../../locales/en/translation.json";

// Phase B (S2) tests: the search mode control is ONE labelled 3-option
// dropdown in the search input's left gutter (global → recursive → folder).
// The trigger is icon-only (it must fit the old ~28px gutter button and never
// push the input), while the open menu shows the full i18n label of every
// mode. With the mode props wired the trigger shows in EVERY query state
// (empty included); the decorative magnifier survives only for callers that
// do not wire the mode props (backward compat).
//
// react-i18next has no initialized instance in the node test env (i18n.ts
// touches localStorage at import time), so we stub useTranslation to resolve
// keys against the real en resources — same pattern as TopNavigationBar.sort.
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

interface TopNavProps {
  isSelectionMode: boolean;
  selectedCount: number;
  onClearSelection: () => void;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  searchMode?: SearchMode;
  onSelectSearchMode?: (mode: SearchMode) => void;
  sortOption: string;
  onSortChange: (option: string) => void;
  token: string | null;
  onNewFolderClick: () => void;
  isInitialMount: React.RefObject<boolean>;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}

function makeProps(overrides: Partial<TopNavProps> = {}): TopNavProps {
  return {
    isSelectionMode: false,
    selectedCount: 0,
    onClearSelection: vi.fn(),
    onBack: vi.fn(),
    hasHistory: false,
    folderHistory: [],
    currentFolderName: "root",
    onBreadcrumbClick: vi.fn(),
    searchQuery: "",
    onSearchChange: vi.fn(),
    sortOption: "name",
    onSortChange: vi.fn(),
    token: "token",
    onNewFolderClick: vi.fn(),
    isInitialMount: { current: true },
    searchInputRef: { current: null },
    ...overrides,
  };
}

// The open menu is the sibling of the expanded trigger inside the dropdown
// root (OptionDropdown's structure). Reading the rows from it keeps the order
// assertion independent of the trigger's own label.
function getOpenMenu(): HTMLElement {
  const trigger = document.querySelector('[aria-expanded="true"]');
  expect(trigger).not.toBeNull();
  const menu = trigger?.nextElementSibling;
  expect(menu).toBeTruthy();
  return menu as HTMLElement;
}

describe("TopNavigationBar search mode dropdown (S2)", () => {
  afterEach(() => {
    cleanup();
  });

  it("global mode: trigger is the Globe icon button, accessible name = the CURRENT mode label", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "",
          searchMode: "global",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole("button", { name: MODE_LABELS.global });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".lucide-globe")).not.toBeNull();
    // Decorative magnifier is replaced by the mode control.
    expect(document.querySelector(".lucide-search")).toBeNull();
    // Icon-only trigger: no label text inside the button.
    expect(trigger.textContent?.trim()).toBe("");
  });

  it("recursive mode: trigger shows the pinned folders artwork, name = recursive label", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "recursive",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: MODE_LABELS.recursive,
    });
    expect(trigger).toBeTruthy();
    // Pinned Tabler folders artwork (not a lucide icon class).
    expect(
      document.querySelector(
        'svg[class*="w-4"][class*="h-4"]:not([class*="lucide"])',
      ),
    ).not.toBeNull();
  });

  it("folder mode: trigger shows the single-folder icon, name = folder label", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "folder",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    expect(
      screen.getByRole("button", { name: MODE_LABELS.folder }),
    ).toBeTruthy();
    expect(document.querySelector(".lucide-folder")).not.toBeNull();
  });

  it("opening the menu lists EXACTLY global → recursive → folder with full labels, current row checked", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "recursive",
          onSelectSearchMode: vi.fn(),
        })}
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
    // The selected row carries the check mark; the other two do not.
    expect(rows[1]?.querySelector(".lucide-check")).not.toBeNull();
    expect(rows[0]?.querySelector(".lucide-check")).toBeNull();
    expect(rows[2]?.querySelector(".lucide-check")).toBeNull();
  });

  it("choosing folder calls onSelectSearchMode('folder') once, closes the menu and NEVER touches the query", () => {
    const onSelectSearchMode = vi.fn();
    const onSearchChange = vi.fn();
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "global",
          onSelectSearchMode,
          onSearchChange,
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: MODE_LABELS.global }));
    const menu = getOpenMenu();
    fireEvent.click(
      within(menu).getByRole("button", { name: MODE_LABELS.folder }),
    );

    expect(onSelectSearchMode).toHaveBeenCalledTimes(1);
    expect(onSelectSearchMode).toHaveBeenCalledWith("folder");
    expect(onSearchChange).not.toHaveBeenCalled();
    // Menu closed: the folder row is gone, only the trigger remains.
    expect(
      screen.queryByRole("button", { name: MODE_LABELS.folder }),
    ).toBeNull();
    expect(
      screen
        .getByRole("button", { name: MODE_LABELS.global })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("choosing recursive from global reports 'recursive' (query untouched)", () => {
    const onSelectSearchMode = vi.fn();
    const onSearchChange = vi.fn();
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "global",
          onSelectSearchMode,
          onSearchChange,
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: MODE_LABELS.global }));
    fireEvent.click(
      within(getOpenMenu()).getByRole("button", {
        name: MODE_LABELS.recursive,
      }),
    );

    expect(onSelectSearchMode).toHaveBeenCalledWith("recursive");
    expect(onSelectSearchMode).toHaveBeenCalledTimes(1);
    expect(onSearchChange).not.toHaveBeenCalled();
  });

  it("choosing global from folder reports 'global' (query untouched)", () => {
    const onSelectSearchMode = vi.fn();
    const onSearchChange = vi.fn();
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "folder",
          onSelectSearchMode,
          onSearchChange,
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: MODE_LABELS.folder }));
    fireEvent.click(
      within(getOpenMenu()).getByRole("button", { name: MODE_LABELS.global }),
    );

    expect(onSelectSearchMode).toHaveBeenCalledWith("global");
    expect(onSearchChange).not.toHaveBeenCalled();
  });

  it("Escape closes the menu and returns focus to the trigger", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "folder",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole("button", { name: MODE_LABELS.folder });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    fireEvent.keyDown(window, { key: "Escape" });

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("empty query + wired props: the mode trigger still shows (user sees the mode before typing)", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "",
          searchMode: "global",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    expect(
      screen.getByRole("button", { name: MODE_LABELS.global }),
    ).toBeTruthy();
  });

  it("whitespace-only query + wired props: trigger still shows (trim-empty behaves like empty)", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "   ",
          searchMode: "folder",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    expect(
      screen.getByRole("button", { name: MODE_LABELS.folder }),
    ).toBeTruthy();
    expect(document.querySelector(".lucide-search")).toBeNull();
  });

  it("REGRESSION (icon vanishes on focus): the dropdown root stacks ABOVE the input (z-10) so the focused input's paint can never cover the control", () => {
    const { rerender } = render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "",
          searchMode: "global",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );
    const trigger = screen.getByRole("button", { name: MODE_LABELS.global });
    // The stacking + absolute gutter anchor live on the dropdown root (the
    // trigger's box is inside it); pin both so the regression cannot return.
    const root = trigger.parentElement;
    expect(root?.className).toContain("z-10");
    expect(root?.className).toContain("absolute");

    // Focus the input (the exact user gesture): control must STILL be there.
    const input = screen.getByRole("textbox", { name: en.omnibox.placeholder });
    input.focus();
    expect(document.activeElement).toBe(input);
    expect(
      screen.getByRole("button", { name: MODE_LABELS.global }),
    ).toBeTruthy();

    // Mode flips via the parent: the folder icon replaces Globe, still stacked.
    rerender(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "",
          searchMode: "folder",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );
    const folderTrigger = screen.getByRole("button", {
      name: MODE_LABELS.folder,
    });
    expect(folderTrigger.parentElement?.className).toContain("z-10");
  });

  it("layout contract: trigger keeps the old ~28px footprint and the input box is unchanged", () => {
    // The old binary toggle was p-1.5 + a 16px icon = 28px over the gutter. The
    // dropdown must not grow past that (it would collide with the input text)
    // and must not change the input's own box.
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "global",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole("button", { name: MODE_LABELS.global });
    expect(trigger.className).toContain("w-7");
    expect(trigger.className).toContain("h-7");
    const input = screen.getByRole("textbox", { name: en.omnibox.placeholder });
    expect(input.className).toContain("w-40");
    expect(input.className).toContain("sm:w-56");
    expect(input.className).toContain("pl-9");
  });

  it("mode props absent: keeps the decorative Search icon, no dropdown (old callers unaffected)", () => {
    render(<TopNavigationBar {...makeProps({ searchQuery: "alpha" })} />);

    expect(document.querySelector(".lucide-search")).not.toBeNull();
    expect(document.querySelector(".lucide-globe")).toBeNull();
    expect(
      screen.queryByRole("button", { name: MODE_LABELS.global }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: MODE_LABELS.folder }),
    ).toBeNull();
  });
});
