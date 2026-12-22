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

// P4 search settings gear: the old search-mode dropdown in the left gutter is
// now a gear button that opens the search settings panel (mode radios,
// advanced filter input, display slot, filter reference). The gear's
// accessible name + title always carry the CURRENT mode, and the trigger keeps
// the old ~28px footprint and z-10 gutter stacking.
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
      i18n: { language: "en" },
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

const SETTINGS_TITLE = en.search.settings_title;

function settingsLabel(mode: SearchMode): string {
  return `${SETTINGS_TITLE}: ${MODE_LABELS[mode]}`;
}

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

function openSettingsPanel(): HTMLElement {
  const trigger = screen.getByRole("button", {
    name: settingsLabel("global"),
  });
  fireEvent.click(trigger);
  return screen.getByRole("dialog", { name: SETTINGS_TITLE });
}

describe("TopNavigationBar search settings gear and mode panel (P4)", () => {
  afterEach(() => {
    cleanup();
  });

  it("global mode: trigger is the gear button, accessible name/title carry the CURRENT mode", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "",
          searchMode: "global",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: settingsLabel("global"),
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("title")).toBe(settingsLabel("global"));
    expect(document.querySelector(".lucide-settings")).not.toBeNull();
    // The old decorative magnifier is replaced by the gear control.
    expect(document.querySelector(".lucide-search")).toBeNull();
    // Icon-only trigger: no label text inside the button.
    expect(trigger.textContent?.trim()).toBe("");
  });

  it("recursive mode: trigger stays a gear and its name/title reflect the recursive mode", () => {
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
      name: settingsLabel("recursive"),
    });
    expect(trigger.getAttribute("title")).toBe(settingsLabel("recursive"));
    expect(document.querySelector(".lucide-settings")).not.toBeNull();
    // The mode icon is not shown until a mode change triggers the temp state.
    expect(document.querySelector(".lucide-globe")).toBeNull();
    expect(document.querySelector(".lucide-folder")).toBeNull();
  });

  it("folder mode: trigger stays a gear and its name/title reflect the folder mode", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "folder",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: settingsLabel("folder"),
    });
    expect(trigger.getAttribute("title")).toBe(settingsLabel("folder"));
    expect(document.querySelector(".lucide-settings")).not.toBeNull();
  });

  it("opening the gear panel lists EXACTLY global → recursive → folder radios with full labels, current row checked", () => {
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
      screen.getByRole("button", { name: settingsLabel("recursive") }),
    );
    const panel = screen.getByRole("dialog", { name: SETTINGS_TITLE });
    const radios = within(panel).getAllByRole<HTMLInputElement>("radio");

    expect(
      radios.map((radio) => radio.closest("label")?.textContent?.trim()),
    ).toEqual([MODE_LABELS.global, MODE_LABELS.recursive, MODE_LABELS.folder]);
    expect(radios.map((radio) => radio.checked)).toEqual([false, true, false]);
    // Each mode keeps its existing icon (Globe, pinned folders, Folder).
    const labels = radios.map((radio) => radio.closest("label"));
    expect(labels[0]?.querySelector(".lucide-globe")).not.toBeNull();
    expect(
      labels[1]?.querySelector('svg:not([class*="lucide"])'),
    ).not.toBeNull();
    expect(labels[2]?.querySelector(".lucide-folder")).not.toBeNull();
  });

  it("choosing folder calls onSelectSearchMode('folder') once, keeps the panel open and NEVER touches the query", () => {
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

    const panel = openSettingsPanel();
    fireEvent.click(
      within(panel).getByRole("radio", { name: MODE_LABELS.folder }),
    );

    expect(onSelectSearchMode).toHaveBeenCalledTimes(1);
    expect(onSelectSearchMode).toHaveBeenCalledWith("folder");
    expect(onSearchChange).not.toHaveBeenCalled();
    // Settings panel is a persistent popover: choosing a mode leaves it open.
    expect(screen.getByRole("dialog", { name: SETTINGS_TITLE })).toBeTruthy();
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

    const panel = openSettingsPanel();
    fireEvent.click(
      within(panel).getByRole("radio", { name: MODE_LABELS.recursive }),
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

    fireEvent.click(
      screen.getByRole("button", { name: settingsLabel("folder") }),
    );
    const panel = screen.getByRole("dialog", { name: SETTINGS_TITLE });
    fireEvent.click(
      within(panel).getByRole("radio", { name: MODE_LABELS.global }),
    );

    expect(onSelectSearchMode).toHaveBeenCalledWith("global");
    expect(onSearchChange).not.toHaveBeenCalled();
  });

  it("Escape closes the panel and returns focus to the gear trigger", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "folder",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: settingsLabel("folder"),
    });
    fireEvent.click(trigger);
    const panel = screen.getByRole("dialog", { name: SETTINGS_TITLE });
    expect(document.activeElement).toBe(panel);

    fireEvent.keyDown(panel, { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: SETTINGS_TITLE })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("clicking inside the panel keeps it open; clicking outside closes it", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "",
          searchMode: "global",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const panel = openSettingsPanel();
    fireEvent.mouseDown(
      within(panel).getByLabelText(en.search.settings_advanced),
    );
    expect(screen.getByRole("dialog", { name: SETTINGS_TITLE })).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog", { name: SETTINGS_TITLE })).toBeNull();
  });

  it("empty query + wired props: the gear trigger still shows (user sees the control before typing)", () => {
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
      screen.getByRole("button", { name: settingsLabel("global") }),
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
      screen.getByRole("button", { name: settingsLabel("folder") }),
    ).toBeTruthy();
    expect(document.querySelector(".lucide-search")).toBeNull();
  });

  it("REGRESSION (icon vanishes on focus): the gear stacks ABOVE the input (z-10) so the focused input's paint can never cover the control", () => {
    const { rerender } = render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "",
          searchMode: "global",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );
    const trigger = screen.getByRole("button", {
      name: settingsLabel("global"),
    });
    expect(trigger.className).toContain("z-10");
    expect(trigger.className).toContain("absolute");

    // Focus the input (the exact user gesture): control must STILL be there.
    const input = screen.getByRole("textbox", { name: en.omnibox.placeholder });
    input.focus();
    expect(document.activeElement).toBe(input);
    expect(
      screen.getByRole("button", { name: settingsLabel("global") }),
    ).toBeTruthy();

    // Mode flips via the parent: the accessible name follows the current mode.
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
      name: settingsLabel("folder"),
    });
    expect(folderTrigger.className).toContain("z-10");
  });

  it("width contract (owner-approved 2026-12-22): gear keeps the 28px footprint and the search box is 400px default, fluid 320px min / 440px focus max", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          searchQuery: "alpha",
          searchMode: "global",
          onSelectSearchMode: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: settingsLabel("global"),
    });
    expect(trigger.className).toContain("w-7");
    expect(trigger.className).toContain("h-7");
    const input = screen.getByRole("textbox", { name: en.omnibox.placeholder });
    // Default clamp: min 320px, fluid 40vw, default cap 400px.
    expect(input.className).toContain("w-[clamp(320px,40vw,400px)]");
    // Focus expansion only at lg breakpoint, capped at 440px.
    expect(input.className).toContain("lg:focus:w-[440px]");
    // Old fixed widths are gone.
    expect(input.className).not.toContain("w-40");
    expect(input.className).not.toContain("sm:w-56");
    expect(input.className).toContain("pl-9");
    expect(input.className).toContain("pr-3");
    expect(input.className).toContain("transition-all");
    expect(input.className).toContain("motion-reduce:transition-none");
  });

  it("mode props absent: keeps the decorative Search icon, no gear or panel (old callers unaffected)", () => {
    render(<TopNavigationBar {...makeProps({ searchQuery: "alpha" })} />);

    expect(document.querySelector(".lucide-search")).not.toBeNull();
    expect(document.querySelector(".lucide-settings")).toBeNull();
    expect(
      screen.queryByRole("button", { name: settingsLabel("global") }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: settingsLabel("folder") }),
    ).toBeNull();
  });
});
