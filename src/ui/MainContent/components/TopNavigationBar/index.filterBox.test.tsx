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
import { TopNavigationBar } from "./index";
import type { SearchMode } from "../../../../hooks/useDriveSearch";
import { db, type DriveFile } from "../../../../db/db";
import { useDriveStore } from "../../../../store/driveStore";
import { readDisplayFilterQuery } from "../../../../utils/displayFilter";
import en from "../../../../locales/en/translation.json";
import viLocale from "../../../../locales/vi/translation.json";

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
  vi.unstubAllGlobals();
  localStorage.clear();
  localeState.language = "en";
  useDriveStore.setState({ rootFolders: [] });
});

function chipBadge(): HTMLElement | null {
  return screen.queryByTestId("search-filter-chip-badge");
}

function chipsPanel(): HTMLElement | null {
  return screen.queryByTestId("search-filter-chips");
}

function stubReducedMotion(reduced: boolean): void {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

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
    expect(wavy).toEqual(["50mb", "flac"]);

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

  it("keeps the inline error and wavy mark across click/select and idle timers (never auto-hides)", () => {
    vi.useFakeTimers();
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    expect(errorLines()).toHaveLength(1);
    expect(
      document.querySelector('[data-testid="search-input-mirror"]'),
    ).not.toBeNull();

    fireEvent.click(input);
    fireEvent.select(input);
    fireEvent.keyUp(input);
    expect(errorLines()).toHaveLength(1);
    expect(
      document.querySelector('[data-testid="search-input-mirror"]'),
    ).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(errorLines()).toHaveLength(1);
    expect(
      document.querySelector('[data-testid="search-input-mirror"]'),
    ).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("never renders the retired generic Invalid value copy in the search box either", () => {
    render(<StatefulBar initialQuery="resolution:potato " />);
    expect(document.body.textContent).not.toContain("Invalid value");
    const wavy = Array.from(
      document.querySelectorAll(".filter-error-wavy"),
    ).map((segment) => segment.textContent);
    expect(wavy).toContain("potato");
  });

  it("hides chips while an error exists, keeps free text working, and restores chips once fixed", () => {
    render(<StatefulBar initialQuery="type:flac alpha type:50mb " />);
    // Chips are temporarily hidden to make room for the inline error.
    expect(filterChipButtons()).toHaveLength(0);
    const input = searchInput();
    expect(input.value).toBe("alpha type:50mb ");
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:50mb`?");

    // Tab applies the did-you-mean suggestion (edits the invalid token only).
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("alpha size:50mb");
    expect(errorLines()).toHaveLength(0);
    // Prior chips are shown again with the same state.
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:flac",
    ]);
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

  it("renders suggestions and inline errors in the same update with no debounce", async () => {
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    fireEvent.focus(input);
    expect(errorLines()).toHaveLength(1);

    fireEvent.change(input, { target: { value: "type:fl" } });
    // Local suggestions and the inline error are both rendered immediately.
    expect(errorLines()).toHaveLength(1);
    expect(errorLines()[0]?.textContent).toContain("Did you mean");
    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByRole("option", { name: /flac/ })).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("Search filter box error placement and persistent inline errors (owner 2026-12-22)", () => {
  it("renders unboxed red error text inside the box right of the input; suggestions stay below the box", () => {
    render(<StatefulBar initialQuery="type:50mb " />);
    const field = screen.getByTestId("search-filter-field");
    const input = searchInput();
    const errors = screen.getByTestId("search-filter-errors");
    expect(field.contains(errors)).toBe(true);
    expect(errors.parentElement).toBe(field);
    expect(
      input.compareDocumentPosition(errors) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(errors.className).not.toMatch(/\b(border|rounded|shadow)\b/);
    expect(errors.className).not.toContain("bg-");
    expect(errors.className).toContain("text-red-600");
    const line = screen.getByTestId("search-filter-error");
    expect(line.textContent).toBe("Did you mean `size:50mb`?");
    expect(line.className).not.toMatch(/border|rounded|bg-|truncate/);

    const wavy = Array.from(field.querySelectorAll(".filter-error-wavy")).map(
      (segment) => segment.textContent,
    );
    expect(wavy).toEqual(["50mb"]);
    expect(
      document.querySelector('[data-testid="search-input-mirror"]')
        ?.textContent,
    ).toBe("type:50mb ");

    // Free text after the errored token is still allowed and opens the
    // suggestion dropdown below the box without covering the inline error.
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "type:50mb s" } });
    const listbox = screen.getByRole("listbox", {
      name: en.filters.suggestions.list_label,
    });
    const popupWrapper = listbox.parentElement;
    expect(popupWrapper?.className).toContain("top-full");
    expect(popupWrapper?.contains(errors)).toBe(false);
    expect(screen.getByTestId("search-filter-errors")).toBe(errors);
    expect(screen.getByTestId("search-filter-error").textContent).toBe(
      "Did you mean `size:50mb`?",
    );
  });

  it("underlines only the wrong part for value, field typo and date errors", () => {
    const wavyOf = (): (string | null)[] =>
      Array.from(document.querySelectorAll(".filter-error-wavy")).map(
        (segment) => segment.textContent,
      );
    const first = render(<StatefulBar initialQuery="size:300m " />);
    expect(wavyOf()).toEqual(["300m"]);
    expect(errorLines()[0]?.textContent).toBe("Did you mean `duration:300m`?");
    first.unmount();

    const second = render(<StatefulBar initialQuery="siz:10mb " />);
    expect(wavyOf()).toEqual(["siz"]);
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:10mb`?");
    second.unmount();

    render(<StatefulBar initialQuery="modified:32/01/2026 " />);
    expect(wavyOf()).toEqual(["32"]);
    expect(errorLines()[0]?.textContent).toBe(
      "Did you mean `modified:31/01/2026`?",
    );
  });

  it("Tab on a wrong field only fixes the field and lands at the value part", () => {
    render(<StatefulBar initialQuery="siz:10mb " />);
    const input = searchInput();
    fireEvent.focus(input);
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:10mb`?");
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("size:10mb");
    expect(input.selectionStart).toBe("size:".length);
    expect(errorLines()).toHaveLength(0);
  });
});

describe("Search filter box blocked new field while an error exists (owner 2026-12-22)", () => {
  const BLOCKED_EN = en.filters.errors.check_highlighted_field;
  const BLOCKED_VI = viLocale.filters.errors.check_highlighted_field;

  function wavyOf(): (string | null)[] {
    return Array.from(document.querySelectorAll(".filter-error-wavy")).map(
      (segment) => segment.textContent,
    );
  }

  it("blocks space-commit of a new field; message replaces the error line for exactly 4000ms", () => {
    vi.useFakeTimers();
    const onSearchChange = vi.fn();
    render(
      <StatefulBar initialQuery="type:50mb " onSearchChange={onSearchChange} />,
    );
    const input = searchInput();
    fireEvent.focus(input);
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:50mb`?");
    const callsBefore = onSearchChange.mock.calls.length;

    fireEvent.change(input, { target: { value: "type:50mb size:10mb " } });
    expect(input.value).toBe("type:50mb ");
    expect(onSearchChange.mock.calls.length).toBe(callsBefore);
    expect(filterChipButtons()).toHaveLength(0);
    expect(errorLines().map((line) => line.textContent)).toEqual([BLOCKED_EN]);
    expect(wavyOf()).toEqual(["50mb"]);

    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_EN);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:50mb`?");
    vi.useRealTimers();
  });

  it("blocks Tab/click on a new-field suggestion while the error exists", () => {
    vi.useFakeTimers();
    render(<StatefulBar initialQuery="type:50mb s" />);
    const input = searchInput();
    fireEvent.focus(input);
    expect(screen.getByRole("listbox")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("type:50mb s");
    expect(filterChipButtons()).toHaveLength(0);
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_EN);

    const option = screen.getByRole("option", { name: /size:/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    expect(input.value).toBe("type:50mb s");
    expect(filterChipButtons()).toHaveLength(0);
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_EN);

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:50mb`?");
    vi.useRealTimers();
  });

  it("allows editing/deleting the invalid token and plain free text; adding works after the error is fixed", () => {
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    fireEvent.focus(input);

    // Free text is not a field: typing it must stay possible.
    fireEvent.change(input, { target: { value: "type:50mb alpha" } });
    expect(input.value).toBe("type:50mb alpha");
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:50mb`?");

    // Editing the invalid value is always allowed (still flagged, no
    // suggestion for this value so only the wavy mark shows).
    fireEvent.change(input, { target: { value: "type:50mbx" } });
    expect(input.value).toBe("type:50mbx");
    expect(wavyOf()).toEqual(["50mbx"]);

    // Deleting removes the error.
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    expect(errorLines()).toHaveLength(0);
    expect(wavyOf()).toEqual([]);

    // Once no error remains, adding a new field works again.
    fireEvent.change(input, { target: { value: "type:flac size:10mb " } });
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:flac",
      "size:10485760",
    ]);
  });

  it("blocks Tab commit of a valid pending condition while an error exists (even with no suggestion copy)", () => {
    vi.useFakeTimers();
    render(<StatefulBar initialQuery="resolution:potato size:10mb" />);
    const input = searchInput();
    fireEvent.focus(input);
    expect(errorLines()).toHaveLength(0);
    expect(wavyOf()).toEqual(["potato"]);

    fireEvent.keyDown(input, { key: "Tab" });
    expect(filterChipButtons()).toHaveLength(0);
    expect(input.value).toBe("resolution:potato size:10mb");
    expect(errorLines().map((line) => line.textContent)).toEqual([BLOCKED_EN]);

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(errorLines()).toHaveLength(0);
    expect(wavyOf()).toEqual(["potato"]);
    vi.useRealTimers();
  });

  it("fixing the error with Tab clears it and allows adding a new field", () => {
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("size:50mb");
    expect(errorLines()).toHaveLength(0);

    fireEvent.change(input, { target: { value: "size:50mb type:flac " } });
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "size:52428800",
      "type:flac",
    ]);
  });

  it("restarts the 4s timer on repeated blocked attempts and resets when the error changes", () => {
    vi.useFakeTimers();
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    fireEvent.change(input, { target: { value: "type:50mb size:10mb " } });
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_EN);

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_EN);
    fireEvent.change(input, { target: { value: "type:50mb size:10mb " } });
    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_EN);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:50mb`?");

    // A different error resets the notice immediately and cancels the timer.
    fireEvent.change(input, { target: { value: "type:50mb size:10mb " } });
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_EN);
    fireEvent.change(input, { target: { value: "type:500mb" } });
    expect(input.value).toBe("type:500mb");
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:500mb`?");
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(errorLines()[0]?.textContent).toBe("Did you mean `size:500mb`?");
    vi.useRealTimers();
  });

  it("uses the vi blocked-field message and restores the vi error after 4s", () => {
    vi.useFakeTimers();
    localeState.language = "vi";
    render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    fireEvent.change(input, { target: { value: "type:50mb size:10mb " } });
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_VI);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(errorLines()[0]?.textContent).toBe("Có phải ý bạn là `size:50mb`?");
    vi.useRealTimers();
  });

  it("cleans up the blocked-field timer on unmount", () => {
    vi.useFakeTimers();
    const { unmount } = render(<StatefulBar initialQuery="type:50mb " />);
    const input = searchInput();
    const baselineTimers = vi.getTimerCount();
    fireEvent.change(input, { target: { value: "type:50mb size:10mb " } });
    expect(errorLines()[0]?.textContent).toBe(BLOCKED_EN);
    expect(vi.getTimerCount()).toBe(baselineTimers + 1);
    unmount();
    expect(vi.getTimerCount()).toBe(baselineTimers);
    vi.useRealTimers();
  });
});

describe("Search filter chips collapse to count badge (owner feedback 2026-12-22)", () => {
  it("Space collapses chips to a borderless count badge matching chip background; badge toggles directional slides", () => {
    vi.useFakeTimers();
    render(<StatefulBar initialQuery="type:flac size:10mb " />);
    const baselineTimers = vi.getTimerCount();
    const input = searchInput();
    const badge = chipBadge();
    expect(badge).not.toBeNull();
    if (badge === null) return;
    expect(badge.tagName).toBe("BUTTON");
    expect(badge.textContent).toBe("2");
    expect(badge.getAttribute("aria-expanded")).toBe("true");
    expect(badge.getAttribute("aria-label")).toContain("2");
    expect(badge.className).toContain("bg-brand-primary/10");
    expect(badge.className).toContain("dark:bg-brand-primary/20");
    expect(badge.className).toContain("text-brand-text");
    expect(
      badge.className.split(/\s+/).some((token) => token.startsWith("border")),
    ).toBe(false);

    const chips = filterChipButtons();
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      expect(chip.className).toContain("bg-brand-primary/10");
      expect(chip.className).toContain("dark:bg-brand-primary/20");
    }
    const panel = chipsPanel();
    expect(panel?.getAttribute("data-state")).toBe("expanded");
    expect(panel?.getAttribute("aria-hidden")).toBeNull();
    expect(panel?.hasAttribute("inert")).toBe(false);

    // Space collapses the chips (they become hidden/inert) while the badge stays.
    fireEvent.keyDown(input, { key: " " });
    expect(badge.getAttribute("aria-expanded")).toBe("false");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("collapsed");
    expect(chipsPanel()?.getAttribute("aria-hidden")).toBe("true");
    expect(chipsPanel()?.hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("button", { name: "type:flac" })).toBeNull();
    const collapsedChips = filterChipButtons();
    expect(collapsedChips).toHaveLength(2);
    for (const chip of collapsedChips) {
      expect(chip.classList.contains("search-filter-chip-exit")).toBe(true);
      expect(chip.classList.contains("search-filter-chip-enter")).toBe(false);
    }
    // Right-to-left exit order: the rightmost chip exits first (0ms).
    expect(
      collapsedChips[1]?.style.getPropertyValue("--search-chip-delay"),
    ).toBe("0ms");
    expect(
      collapsedChips[0]?.style.getPropertyValue("--search-chip-delay"),
    ).toBe("20ms");

    // Clicking the badge expands with a left-to-right reveal animation.
    fireEvent.click(badge);
    expect(badge.getAttribute("aria-expanded")).toBe("true");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("expanded");
    expect(chipsPanel()?.getAttribute("aria-hidden")).toBeNull();
    expect(chipsPanel()?.hasAttribute("inert")).toBe(false);
    expect(screen.queryByRole("button", { name: "type:flac" })).not.toBeNull();
    const expandedChips = filterChipButtons();
    for (const chip of expandedChips) {
      expect(chip.classList.contains("search-filter-chip-enter")).toBe(true);
      expect(chip.classList.contains("search-filter-chip-exit")).toBe(false);
    }
    expect(
      expandedChips[0]?.style.getPropertyValue("--search-chip-delay"),
    ).toBe("0ms");
    expect(
      expandedChips[1]?.style.getPropertyValue("--search-chip-delay"),
    ).toBe("20ms");

    // Clicking again hides them toward the right and leaves no timers behind.
    fireEvent.click(badge);
    expect(badge.getAttribute("aria-expanded")).toBe("false");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("collapsed");
    expect(
      filterChipButtons()[0]?.classList.contains("search-filter-chip-exit"),
    ).toBe(true);
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it("has no badge without chips, commits on Space then collapses, and updates the count while collapsed", () => {
    render(<StatefulBar />);
    const input = searchInput();
    expect(chipBadge()).toBeNull();
    fireEvent.keyDown(input, { key: " " });
    expect(chipBadge()).toBeNull();

    fireEvent.change(input, { target: { value: "type:flac" } });
    fireEvent.keyDown(input, { key: " " });
    fireEvent.change(input, { target: { value: "type:flac " } });
    expect(chipBadge()?.textContent).toBe("1");
    expect(chipBadge()?.getAttribute("aria-expanded")).toBe("false");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("collapsed");

    // A new chip committed while collapsed updates the badge count and stays collapsed.
    fireEvent.change(input, { target: { value: "size:10mb " } });
    expect(chipBadge()?.textContent).toBe("2");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("collapsed");
    expect(screen.queryByRole("button", { name: "type:flac" })).toBeNull();
  });

  it("hides badge and chips during an error and restores the collapsed state after fixing it", () => {
    render(<StatefulBar initialQuery="type:flac size:10mb " />);
    const input = searchInput();
    const badge = chipBadge();
    if (badge === null) throw new Error("expected chip badge");
    fireEvent.keyDown(input, { key: " " });
    expect(badge.getAttribute("aria-expanded")).toBe("false");

    fireEvent.change(input, { target: { value: "type:50mb " } });
    expect(errorLines()).toHaveLength(1);
    expect(chipBadge()).toBeNull();
    expect(chipsPanel()).toBeNull();

    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(errorLines()).toHaveLength(0);
    expect(chipBadge()?.textContent).toBe("2");
    expect(chipBadge()?.getAttribute("aria-expanded")).toBe("false");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("collapsed");
    expect(screen.queryByRole("button", { name: "type:flac" })).toBeNull();
  });

  it("preserves the expanded state across an error and ignores Space while the error is visible", () => {
    render(<StatefulBar initialQuery="type:flac type:50mb " />);
    expect(filterChipButtons()).toHaveLength(0);
    expect(chipBadge()).toBeNull();
    const input = searchInput();
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: " " });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(errorLines()).toHaveLength(0);
    expect(chipBadge()?.getAttribute("aria-expanded")).toBe("true");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("expanded");
    expect(filterChipButtons().map((chip) => chip.textContent)).toEqual([
      "type:flac",
    ]);
  });

  it("respects prefers-reduced-motion: instant collapse and opacity-only expand class", () => {
    stubReducedMotion(true);
    render(<StatefulBar initialQuery="type:flac size:10mb " />);
    const badge = chipBadge();
    if (badge === null) throw new Error("expected chip badge");

    fireEvent.click(badge);
    expect(badge.getAttribute("aria-expanded")).toBe("false");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("collapsed");
    for (const chip of filterChipButtons()) {
      expect(chip.classList.contains("search-filter-chip-exit")).toBe(false);
      expect(chip.classList.contains("search-filter-chip-enter")).toBe(false);
    }

    fireEvent.click(badge);
    expect(badge.getAttribute("aria-expanded")).toBe("true");
    for (const chip of filterChipButtons()) {
      expect(chip.classList.contains("search-filter-chip-enter-reduced")).toBe(
        true,
      );
      expect(chip.classList.contains("search-filter-chip-enter")).toBe(false);
    }
  });

  it("rapid badge clicks settle on a deterministic final state without queued timers", () => {
    vi.useFakeTimers();
    render(<StatefulBar initialQuery="type:flac size:10mb " />);
    const baselineTimers = vi.getTimerCount();
    const badge = chipBadge();
    if (badge === null) throw new Error("expected chip badge");

    fireEvent.click(badge);
    fireEvent.click(badge);
    fireEvent.click(badge);
    fireEvent.click(badge);
    expect(badge.getAttribute("aria-expanded")).toBe("true");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("expanded");
    expect(
      filterChipButtons().every((chip) =>
        chip.classList.contains("search-filter-chip-enter"),
      ),
    ).toBe(true);

    fireEvent.click(badge);
    expect(badge.getAttribute("aria-expanded")).toBe("false");
    expect(chipsPanel()?.getAttribute("data-state")).toBe("collapsed");
    expect(
      filterChipButtons().every((chip) =>
        chip.classList.contains("search-filter-chip-exit"),
      ),
    ).toBe(true);
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it("selects the Unknown group from search box suggestions and inserts the canonical token", async () => {
    await db.files.bulkPut([makeFile("f1", "A.mp3")]);
    render(<StatefulBar />);
    const input = searchInput();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "artist:" } });
    const option = await screen.findByRole("option", { name: /Unknown/ });
    fireEvent.click(option);
    await waitFor(() => {
      expect(filterChipButtons().map((chip) => chip.textContent)).toContain(
        "artist:unknown",
      );
    });
  });
});
