// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import type React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { TopNavigationBar } from "./TopNavigationBar";
import type { SearchMode } from "../../../hooks/useDriveSearch";
import { db, type DriveFile } from "../../../db/db";
import { useDriveStore } from "../../../store/driveStore";
import { readDisplayFilterQuery } from "../../../utils/displayFilter";
import en from "../../../locales/en/translation.json";
import viLocale from "../../../locales/vi/translation.json";

const localeState = vi.hoisted((): { language: "en" | "vi" } => ({
  language: "en",
}));

vi.mock("react-i18next", () => {
  const resolveKey = (resource: unknown, key: string): string | undefined => {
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
    useTranslation: () => {
      const resource = localeState.language === "vi" ? viLocale : en;
      return {
        i18n: { language: localeState.language },
        t: (key: string, defaultValue?: string) =>
          resolveKey(resource, key) ?? defaultValue ?? key,
      };
    },
  };
});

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
  onSearchEnter?: (() => boolean) | undefined;
  searchMode: SearchMode;
  onSelectSearchMode: (mode: SearchMode) => void;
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
    searchMode: "global",
    onSelectSearchMode: vi.fn(),
    sortOption: "name",
    onSortChange: vi.fn(),
    token: "token",
    onNewFolderClick: vi.fn(),
    isInitialMount: { current: true },
    searchInputRef: { current: null },
    ...overrides,
  };
}

function StatefulBar({
  initialQuery = "",
  ...overrides
}: Partial<TopNavProps> & { initialQuery?: string }) {
  const [query, setQuery] = useState(initialQuery);
  return (
    <TopNavigationBar
      {...makeProps({
        ...overrides,
        searchQuery: query,
        onSearchChange: (next) => {
          setQuery(next);
          overrides.onSearchChange?.(next);
        },
      })}
    />
  );
}

function searchInput(): HTMLInputElement {
  const placeholder =
    localeState.language === "vi"
      ? viLocale.omnibox.placeholder
      : en.omnibox.placeholder;
  return screen.getByRole("textbox", { name: placeholder });
}

function filterChipButtons(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll('[data-testid="search-filter-chip"]'),
  );
}

function errorLines(): HTMLElement[] {
  return screen.queryAllByTestId("search-filter-error");
}

function makeFile(id: string, name: string, parentId = "root-a"): DriveFile {
  return {
    id,
    name,
    mimeType: name.endsWith(".flac") ? "audio/flac" : "audio/mpeg",
    parentId,
    trashed: false,
    isFolder: false,
    userEmail: "default",
  };
}

beforeEach(async () => {
  localeState.language = "en";
  useDriveStore.setState({ rootFolders: [] });
  await db.files.clear();
  await db.metadataCache.clear();
  await db.telegramTracks.clear();
  await db.playCounts.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  localeState.language = "en";
  useDriveStore.setState({ rootFolders: [] });
});

describe("Search filter box chips and two-way panel sync (P5)", () => {
  it("commits a complete condition on trailing space, preserves free text, and edits/removes the chip", () => {
    render(<StatefulBar />);
    const input = searchInput();
    input.focus();

    fireEvent.change(input, { target: { value: "alpha" } });
    expect(input.value).toBe("alpha");

    fireEvent.change(input, { target: { value: "alpha type:flac " } });
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:flac",
    ]);
    expect(input.value).toBe("alpha");

    // Free text after the chip keeps its trailing space while typing.
    fireEvent.change(input, { target: { value: "song " } });
    expect(input.value).toBe("song ");
    expect(filterChipButtons()).toHaveLength(1);

    // Clicking the chip loads it back into the input for editing.
    const chipTextButton = screen.getByRole("button", { name: "type:flac" });
    fireEvent.click(chipTextButton);
    expect(filterChipButtons()).toHaveLength(0);
    expect(input.value).toBe("song type:flac");

    // Re-commit and remove through the × button.
    fireEvent.change(input, { target: { value: "type:flac " } });
    expect(filterChipButtons()).toHaveLength(1);
    fireEvent.click(
      screen.getByRole("button", { name: "Remove filter type:flac" }),
    );
    expect(filterChipButtons()).toHaveLength(0);
    expect(input.value).toBe("");
  });

  it("Ctrl+Backspace deletes the last chip when the input is empty or caret is at start", () => {
    render(<StatefulBar initialQuery="type:flac size:10mb " />);
    const input = searchInput();
    expect(filterChipButtons()).toHaveLength(2);
    input.focus();

    fireEvent.keyDown(input, { key: "Backspace", ctrlKey: true });
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:flac",
    ]);

    // With text in the input and the caret at the start, it still removes the
    // last chip; with raw text and caret after it, Backspace stays text editing.
    fireEvent.change(input, { target: { value: "abc" } });
    input.setSelectionRange(0, 0);
    fireEvent.keyDown(input, { key: "Backspace", ctrlKey: true });
    expect(filterChipButtons()).toHaveLength(0);
    expect(input.value).toBe("abc");

    fireEvent.change(input, { target: { value: "abc" } });
    input.setSelectionRange(3, 3);
    fireEvent.keyDown(input, { key: "Backspace", ctrlKey: true });
    expect(input.value).toBe("abc");
  });

  it("canonicalizes typed vi aliases into the shared query and commits on Tab", () => {
    localeState.language = "vi";
    const onSearchChange = vi.fn();
    render(
      <StatefulBar onSearchChange={onSearchChange} onSearchEnter={undefined} />,
    );
    const input = searchInput();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "loai:flac " } });
    expect(onSearchChange).toHaveBeenLastCalledWith("type:flac ");
    expect(filterChipButtons()).toHaveLength(1);

    cleanup();
    localeState.language = "en";
    render(<StatefulBar initialQuery="size:>10mb" />);
    const enInput = searchInput();
    fireEvent.focus(enInput);
    fireEvent.keyDown(enInput, { key: "Tab" });
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "size:>10485760",
    ]);
    expect(enInput.value).toBe("");
  });

  it("keeps main search chips/free text independent from the Display filter and has no panel Advanced input", () => {
    localStorage.clear();
    render(<StatefulBar initialQuery="type:flac hello" />);
    fireEvent.click(screen.getByTestId("search-settings-trigger"));
    const panel = screen.getByRole("dialog", {
      name: en.search.settings_title,
    });
    expect(within(panel).queryByText(/advanced filters/i)).toBeNull();
    expect(
      within(panel).queryByRole("textbox", { name: /advanced filters/i }),
    ).toBeNull();

    const displayInput = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.change(displayInput, { target: { value: "type:mp3" } });
    expect(readDisplayFilterQuery()).toBe("type:mp3");
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:flac",
    ]);
    expect(searchInput().value).toBe("hello");

    // Removing a main-search chip updates only the session search state.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove filter type:flac" }),
    );
    expect(filterChipButtons()).toHaveLength(0);
    expect(searchInput().value).toBe("hello");
    expect(readDisplayFilterQuery()).toBe("type:mp3");

    // Plain text in Display is ignored and never touches the main search.
    fireEvent.change(displayInput, { target: { value: "world" } });
    expect(readDisplayFilterQuery()).toBe("type:mp3");
    expect(displayInput.value).toBe("world");
    expect(searchInput().value).toBe("hello");
  });
});

describe("Search filter box suggestions (P5)", () => {
  it("suggests vi field completions, accepts with Tab, then shows value suggestions with counts", async () => {
    localeState.language = "vi";
    useDriveStore.setState({
      rootFolders: [{ id: "root-a", name: "Music", source: "google" }],
    });
    await db.files.bulkPut([
      makeFile("f1", "One.mp3"),
      makeFile("f2", "Two.mp3"),
      makeFile("f3", "Three.flac"),
    ]);

    render(<StatefulBar />);
    const input = searchInput();
    input.focus();
    fireEvent.change(input, { target: { value: "lo" } });

    const listbox = screen.getByRole("listbox", {
      name: viLocale.filters.suggestions.list_label,
    });
    const fieldOption = within(listbox)
      .getAllByRole("option")
      .find((option) => option.textContent?.includes("loai:") === true);
    expect(fieldOption).toBeTruthy();

    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("loai:");
    expect(screen.getByRole("combobox")).toBeTruthy();

    const valueList = await screen.findByRole("listbox", {
      name: viLocale.filters.suggestions.list_label,
    });
    await waitFor(() => {
      const flacOption = within(valueList).getByRole("option", {
        name: /flac/,
      });
      expect(flacOption.textContent).toContain("1");
    });
    const mp3Option = within(valueList).getByRole("option", {
      name: /mp3/,
    });
    expect(mp3Option.textContent).toContain("2");
  });

  it("gates vi aliases in English (no loai: suggestion for lo)", () => {
    render(<StatefulBar />);
    const input = searchInput();
    input.focus();
    fireEvent.change(input, { target: { value: "lo" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByText("loai:")).toBeNull();
  });

  it("accepts a value correction with Tab without chipping it, keeping the value editable", () => {
    render(<StatefulBar />);
    const input = searchInput();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "type:flc" } });
    expect(filterChipButtons()).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(filterChipButtons()).toHaveLength(0);
    expect(input.value).toBe("type:flac");
  });

  it("supports ArrowDown+Enter to pick a value and commits it into a chip", () => {
    render(<StatefulBar />);
    const input = searchInput();
    input.focus();
    fireEvent.change(input, { target: { value: "type:" } });

    const listbox = screen.getByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options[0]?.textContent).toContain("audio");
    expect(options[1]?.textContent).toContain("video");
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0]?.id);

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(options[1]?.id);
    fireEvent.keyDown(input, { key: "Enter" });

    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:video",
    ]);
    expect(input.value).toBe("");
  });

  it("clicking a suggestion applies it; Escape closes only the popup and click-outside closes it", () => {
    render(<StatefulBar />);
    const input = searchInput();
    input.focus();
    fireEvent.change(input, { target: { value: "type:" } });

    const option = screen.getByRole("option", { name: /image/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:image",
    ]);

    fireEvent.change(input, { target: { value: "type:" } });
    expect(screen.getByRole("listbox")).toBeTruthy();
    const windowBubble = vi.fn();
    window.addEventListener("keydown", windowBubble);
    try {
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(input.value).toBe("type:");
      expect(windowBubble).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", windowBubble);
    }

    fireEvent.change(input, { target: { value: "type:v" } });
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("Search filter box errors and did-you-mean (P5)", () => {
  it("renders per-condition red wavy spans and localized did-you-mean lines", () => {
    render(<StatefulBar initialQuery="type:50mb size:flac " />);

    const lines = errorLines().map((line) => line.textContent);
    expect(lines).toEqual([
      "Did you mean `size:50mb`?",
      "Did you mean `type:flac`?",
    ]);
    const wavy = Array.from(
      document.querySelectorAll(".filter-error-wavy"),
    ).map((segment) => segment.textContent);
    expect(wavy).toEqual(["type:50mb", "size:flac"]);

    localeState.language = "vi";
    cleanup();
    render(<StatefulBar initialQuery="type:50mb " />);
    expect(errorLines()[0]?.textContent).toBe("Có phải ý bạn là `size:50mb`?");
  });

  it("Tab fixes a did-you-mean segment and lands at the value part", () => {
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    fireEvent.focus(input);
    expect(errorLines()).toHaveLength(1);

    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("size:50mb");
    expect(input.selectionStart).toBe("size:".length);
    // Diagnostics are hidden while the control revalidates.
    expect(errorLines()).toHaveLength(0);
  });

  it("Tab on a wrong field did-you-mean keeps the corrected field editable and suggests values", () => {
    localeState.language = "vi";
    render(<StatefulBar initialQuery="loaj:flac " />);
    const input = searchInput();
    fireEvent.focus(input);
    expect(errorLines()[0]?.textContent).toContain("loai:flac");

    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("loai:flac");
    expect(input.selectionStart).toBe("loai:".length);
    const listbox = screen.getByRole("listbox", {
      name: viLocale.filters.suggestions.list_label,
    });
    expect(within(listbox).getByRole("option", { name: /flac/ })).toBeTruthy();
  });

  it("hides error guidance on click/selection and revalidates after the debounce", async () => {
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    expect(errorLines()).toHaveLength(1);

    fireEvent.click(input);
    expect(errorLines()).toHaveLength(0);
    await waitFor(
      () => {
        expect(errorLines()).toHaveLength(1);
      },
      { timeout: 600 },
    );
  });

  it("never renders the retired generic Invalid value copy in the search box either", () => {
    render(<StatefulBar initialQuery="resolution:potato " />);
    expect(document.body.textContent).not.toContain("Invalid value");
    const wavy = Array.from(
      document.querySelectorAll(".filter-error-wavy"),
    ).map((segment) => segment.textContent);
    expect(wavy).toContain("resolution:potato");
  });

  it("keeps valid conditions and free text working while showing invalid-condition guidance", () => {
    render(<StatefulBar initialQuery="type:flac alpha type:50mb " />);
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:flac",
    ]);
    expect(searchInput().value).toBe("alpha type:50mb ");
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:50mb`?");
  });
});

describe("Search filter box local suggestions are synchronous (owner feedback 2026-12-22)", () => {
  it("updates suggestions on every character without advancing fake timers", () => {
    vi.useFakeTimers();
    render(<StatefulBar />);
    const input = searchInput();
    input.focus();

    fireEvent.change(input, { target: { value: "s" } });
    const first = within(screen.getByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.textContent ?? "");
    expect(first.some((text) => text.includes("source:"))).toBe(true);
    expect(first.some((text) => text.includes("size:"))).toBe(true);

    fireEvent.change(input, { target: { value: "si" } });
    const second = within(screen.getByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.textContent ?? "");
    expect(second.some((text) => text.includes("size:"))).toBe(true);
    expect(second.some((text) => text.includes("source:"))).toBe(false);

    fireEvent.change(input, { target: { value: "siz" } });
    const listbox = screen.getByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options[0]?.textContent).toContain("size:");
    expect(
      within(options[0] as HTMLElement).getByTestId(
        "filter-suggestion-highlight",
      ).textContent,
    ).toBe("siz");
    // No fake timer was advanced between the three character updates.
  });

  it("caps the list at 10 rows with no scrollbar and highlights matched/corrected chars", async () => {
    render(<StatefulBar />);
    const input = searchInput();
    input.focus();
    fireEvent.change(input, { target: { value: "type:" } });

    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getAllByRole("option")).toHaveLength(10);
    expect(listbox.className).toContain("overflow-hidden");
    expect(listbox.className).not.toContain("overflow-y-auto");
    expect(listbox.className).not.toContain("max-h-56");

    fireEvent.change(input, { target: { value: "type:fl" } });
    const flac = screen.getByRole("option", { name: /flac/ });
    expect(
      within(flac).getByTestId("filter-suggestion-highlight").textContent,
    ).toBe("fl");

    fireEvent.change(input, { target: { value: "type:flc" } });
    const corrected = screen.getByRole("option", { name: /flac/ });
    expect(
      within(corrected).getByTestId("filter-suggestion-highlight").textContent,
    ).toBe("a");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("does not gate suggestions on the diagnostics debounce", async () => {
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    fireEvent.focus(input);
    expect(errorLines()).toHaveLength(1);

    fireEvent.change(input, { target: { value: "type:fl" } });
    // Diagnostics are hidden while the 200ms timer is still pending...
    expect(errorLines()).toHaveLength(0);
    // ...but local suggestions are already rendered in the same update.
    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByRole("option", { name: /flac/ })).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});
