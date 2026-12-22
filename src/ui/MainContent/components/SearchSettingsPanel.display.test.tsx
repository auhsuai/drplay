// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type React from "react";
import { TopNavigationBar } from "./TopNavigationBar";
import type { SearchMode } from "../../../hooks/useDriveSearch";
import { FIELD_DEFS, FIELD_IDS } from "../../../search/filters";
import { acceptedAliases } from "../../../search/filters/fields";
import {
  DISPLAY_FILTER_KEY,
  readDisplayFilterQuery,
  writeDisplayFilterQuery,
} from "../../../utils/displayFilter";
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

function localeResource(): typeof en | typeof viLocale {
  return localeState.language === "vi" ? viLocale : en;
}

function openPanel(): HTMLElement {
  fireEvent.click(screen.getByTestId("search-settings-trigger"));
  const title = localeResource().search.settings_title;
  return screen.getByRole("dialog", { name: title });
}

function fieldPicker(panel: HTMLElement): HTMLButtonElement {
  return within(panel).getByRole<HTMLButtonElement>("button", {
    name: localeResource().search.display_field,
  });
}

function openFieldMenu(panel: HTMLElement): {
  picker: HTMLButtonElement;
  menu: HTMLElement;
} {
  const picker = fieldPicker(panel);
  fireEvent.click(picker);
  const menu = picker.nextElementSibling;
  expect(menu).toBeTruthy();
  return { picker, menu: menu as HTMLElement };
}

function errorLines(panel: HTMLElement): HTMLElement[] {
  return within(panel).queryAllByTestId("display-filter-error");
}

function wavyTokens(panel: HTMLElement): string[] {
  return Array.from(panel.querySelectorAll(".filter-error-wavy")).map(
    (segment) => segment.textContent ?? "",
  );
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  localeState.language = "en";
});

describe("display filter controls in the search settings panel (P6)", () => {
  it("exposes every FIELD_DEFS field in the custom dropdown with en labels and aliases only; no native select", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();

    // Native WebView <select> is forbidden — the field picker is the app's
    // custom dark menu dropdown.
    expect(panel.querySelector("select")).toBeNull();

    const { picker, menu } = openFieldMenu(panel);
    expect(picker.textContent).toContain(en.search.display_choose_field);
    const buttons = within(menu).getAllByRole("button");
    expect(buttons).toHaveLength(FIELD_DEFS.length);

    for (const def of FIELD_DEFS) {
      const button = buttons.find((candidate) =>
        candidate.textContent?.includes(en.filters.fields[def.id].label),
      );
      expect(button, `option for ${def.id}`).toBeDefined();
      const text = button?.textContent ?? "";
      expect(text).toContain(en.filters.fields[def.id].label);
      for (const alias of acceptedAliases(def.aliases, "en")) {
        expect(text, `${def.id} alias ${alias}`).toContain(alias);
      }
      for (const viOnly of def.aliases.viExtra) {
        expect(text).not.toContain(viOnly);
      }
    }
    const optionIds = buttons.map((button) =>
      button.textContent?.startsWith(en.filters.fields.type.label),
    );
    expect(optionIds.some(Boolean)).toBe(true);
    const orderedLabels = buttons.map((button) =>
      FIELD_DEFS.find((def) =>
        button.textContent?.includes(en.filters.fields[def.id].label),
      ),
    );
    expect(orderedLabels.map((def) => def?.id)).toEqual([...FIELD_IDS]);
  });

  it("switches the exposed aliases to the vi catalog when the language is vi", () => {
    localeState.language = "vi";
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    expect(panel.querySelector("select")).toBeNull();
    const { menu } = openFieldMenu(panel);
    const buttons = within(menu).getAllByRole("button");
    for (const def of FIELD_DEFS) {
      const button = buttons.find((candidate) =>
        candidate.textContent?.includes(viLocale.filters.fields[def.id].label),
      );
      expect(button, `option for ${def.id}`).toBeDefined();
      const text = button?.textContent ?? "";
      expect(text).toContain(viLocale.filters.fields[def.id].label);
      for (const alias of acceptedAliases(def.aliases, "vi")) {
        expect(text).toContain(alias);
      }
    }
    const typeButton = buttons.find((candidate) =>
      candidate.textContent?.includes(viLocale.filters.fields.type.label),
    );
    expect(typeButton?.textContent).toContain("loai");
    expect(typeButton?.textContent).not.toContain("dinhdang · dinhdang");
  });

  it("inserts a field prefix into the draft only and persists once a valid condition is committed", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );

    let opened = openFieldMenu(panel);
    fireEvent.click(
      within(opened.menu).getByRole("button", {
        name: new RegExp(en.filters.fields.type.label),
      }),
    );
    expect(input.value).toBe("type:");
    expect(readDisplayFilterQuery()).toBe("");
    expect(localStorage.getItem(DISPLAY_FILTER_KEY)).toBeNull();

    // `type:` is an unresolved error (missing value), so picking another field
    // is blocked (temporary notice, draft stays editable).
    opened = openFieldMenu(panel);
    fireEvent.click(
      within(opened.menu).getByRole("button", {
        name: new RegExp(en.filters.fields.size.label),
      }),
    );
    expect(input.value).toBe("type:");
    expect(errorLines(panel).map((line) => line.textContent)).toEqual([
      en.filters.errors.check_highlighted_field,
    ]);
    expect(readDisplayFilterQuery()).toBe("");

    // Editing the invalid token into a valid value persists it and clears the
    // error, so adding another field is allowed again.
    fireEvent.change(input, { target: { value: "type:flac" } });
    expect(readDisplayFilterQuery()).toBe("type:flac");
    expect(JSON.parse(localStorage.getItem(DISPLAY_FILTER_KEY) ?? "")).toEqual({
      version: 1,
      query: "type:flac",
    });
    expect(errorLines(panel)).toHaveLength(0);

    opened = openFieldMenu(panel);
    fireEvent.click(
      within(opened.menu).getByRole("button", {
        name: new RegExp(en.filters.fields.size.label),
      }),
    );
    expect(input.value).toBe("type:flac size:");
    expect(readDisplayFilterQuery()).toBe("type:flac");
  });

  it("custom dropdown supports Arrow/Enter keyboard selection and Esc closes only the menu", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const { picker } = openFieldMenu(panel);
    fireEvent.keyDown(picker, { key: "Escape" });
    expect(picker.nextElementSibling).toBeNull();
    expect(openPanelExists()).toBe(true);

    // Re-close panel flow: reopen fresh and drive with keyboard.
    fireEvent.keyDown(fieldPicker(panel), { key: "Escape" });
    expect(openPanelExists()).toBe(false);
  });

  it("ArrowDown opens the field menu on the first option, Arrow moves focus, Enter selects", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const picker = fieldPicker(panel);
    picker.focus();

    fireEvent.keyDown(picker, { key: "ArrowDown" });
    const menu = picker.nextElementSibling as HTMLElement | null;
    expect(menu).toBeTruthy();
    const buttons = within(menu as HTMLElement).getAllByRole<HTMLButtonElement>(
      "button",
    );
    expect(document.activeElement).toBe(buttons[0]);

    fireEvent.keyDown(buttons[0] as HTMLButtonElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(buttons[1]);

    fireEvent.keyDown(buttons[1] as HTMLButtonElement, { key: "Enter" });
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    expect(input.value).toBe(`${FIELD_DEFS[1]?.aliases.en[0] ?? ""}:`);
    expect(readDisplayFilterQuery()).toBe("");
    expect(picker.nextElementSibling).toBeNull();
  });

  it("clicking outside the field menu (inside the panel) closes only the menu", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const { picker } = openFieldMenu(panel);
    fireEvent.mouseDown(within(panel).getByTestId("display-filter-input"));
    expect(picker.nextElementSibling).toBeNull();
    expect(openPanelExists()).toBe(true);
  });

  it("persists valid conditions only across remount, shows invalid errors immediately, and clears", () => {
    const first = render(<TopNavigationBar {...makeProps()} />);
    let panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.change(input, { target: { value: "type:flac" } });
    expect(readDisplayFilterQuery()).toBe("type:flac");

    fireEvent.change(input, { target: { value: "type:flac bogus:1" } });
    expect(input.value).toBe("type:flac bogus:1");
    expect(readDisplayFilterQuery()).toBe("type:flac");
    // No debounce/idle wait: errors render in the same update.
    expect(within(panel).getByTestId("display-filter-errors")).toBeTruthy();
    expect(
      within(panel).getAllByTestId("display-filter-error").length,
    ).toBeGreaterThan(0);
    expect(panel.textContent).not.toContain("Invalid value");

    first.unmount();
    render(<TopNavigationBar {...makeProps()} />);
    panel = openPanel();
    const remountedInput = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    expect(remountedInput.value).toBe("type:flac");
    expect(within(panel).queryByTestId("display-filter-errors")).toBeNull();

    fireEvent.click(within(panel).getByTestId("display-filter-clear"));
    expect(remountedInput.value).toBe("");
    expect(readDisplayFilterQuery()).toBe("");
    expect(within(panel).queryByTestId("display-filter-errors")).toBeNull();
  });

  it("shows only red wavy wrong token and a small Did-you-mean line (no Invalid value box), en and vi", () => {
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();

    expect(errorLines(panel).map((line) => line.textContent)).toEqual([
      "Did you mean `size:50mb`?",
    ]);
    expect(wavyTokens(panel)).toEqual(["50mb"]);
    const errors = within(panel).getByTestId("display-filter-errors");
    expect(errors.className).not.toContain("border");
    expect(errors.className).not.toContain("rounded");
    expect(errors.className).not.toContain("bg-white");
    expect(errors.className).not.toContain("bg-red");
    expect(panel.textContent).not.toContain("Invalid value");

    localeState.language = "vi";
    cleanup();
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const viPanel = openPanel();
    expect(errorLines(viPanel).map((line) => line.textContent)).toEqual([
      "Có phải ý bạn là `size:50mb`?",
    ]);
    expect(viPanel.textContent).not.toContain("Giá trị không hợp lệ");
  });

  it("multiple errors each get their own suggestion line and wavy wrong token", () => {
    writeDisplayFilterQuery("type:50mb size:flac");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    expect(errorLines(panel).map((line) => line.textContent)).toEqual([
      "Did you mean `size:50mb`?",
      "Did you mean `type:flac`?",
    ]);
    expect(wavyTokens(panel)).toEqual(["50mb", "flac"]);
  });

  it("Tab replaces the wrong segment with the did-you-mean suggestion and lands at the value part", () => {
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    input.focus();
    expect(errorLines(panel)).toHaveLength(1);

    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("size:50mb");
    expect(readDisplayFilterQuery()).toBe("size:52428800");
    expect(input.selectionStart).toBe("size:".length);
    expect(input.selectionEnd).toBe("size:".length);
    expect(errorLines(panel)).toHaveLength(0);
  });

  it("keeps the inline error and wavy mark across click/select and idle timers (never auto-hides)", () => {
    vi.useFakeTimers();
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    expect(errorLines(panel)).toHaveLength(1);
    expect(
      within(panel).queryByTestId("display-filter-input-mirror"),
    ).not.toBeNull();

    fireEvent.click(input);
    fireEvent.select(input);
    fireEvent.keyUp(input);
    expect(errorLines(panel)).toHaveLength(1);
    expect(
      within(panel).queryByTestId("display-filter-input-mirror"),
    ).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(errorLines(panel)).toHaveLength(1);
    expect(
      within(panel).queryByTestId("display-filter-input-mirror"),
    ).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("never renders the retired generic Invalid value copy for a no-suggestion error", () => {
    writeDisplayFilterQuery("resolution:potato");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    expect(wavyTokens(panel)).toContain("potato");
    expect(panel.textContent).not.toContain("Invalid value");
    const errors = within(panel).queryByTestId("display-filter-errors");
    if (errors !== null) {
      expect(errors.className).not.toContain("border");
      expect(errors.className).not.toContain("bg-white");
    }
  });

  it("keeps session search query and persistent display filter state separate, with no Advanced Filters input", () => {
    const onSearchChange = vi.fn();
    writeDisplayFilterQuery("artist:abc");
    render(
      <TopNavigationBar
        {...makeProps({ searchQuery: "hello type:flac", onSearchChange })}
      />,
    );
    const panel = openPanel();
    expect(within(panel).queryByText(/advanced filters/i)).toBeNull();
    const displayInput = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    expect(displayInput.value).toBe("artist:abc");

    fireEvent.change(displayInput, { target: { value: "type:flac" } });
    expect(onSearchChange).not.toHaveBeenCalled();
    expect(readDisplayFilterQuery()).toBe("type:flac");

    // Plain text in Display neither persists nor touches the main search.
    fireEvent.change(displayInput, { target: { value: "hello" } });
    expect(displayInput.value).toBe("hello");
    expect(readDisplayFilterQuery()).toBe("type:flac");
    expect(onSearchChange).not.toHaveBeenCalled();
    expect(localStorage.getItem("drplay_search_query")).toBeNull();
  });

  it("shows persisted display filter in the input on open", () => {
    writeDisplayFilterQuery("watched:true");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    expect(
      within(panel).getByTestId<HTMLInputElement>("display-filter-input").value,
    ).toBe("watched:true");
  });

  it("shows local suggestions synchronously on the display filter input with highlight, Tab accept, commit and Esc dismiss", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    input.focus();

    fireEvent.change(input, { target: { value: "ty" } });
    const list = within(panel).getByTestId("display-filter-suggestions");
    const typeOption = within(list).getByRole("option", {
      name: /type:/,
    });
    expect(
      within(typeOption).getByTestId("filter-suggestion-highlight").textContent,
    ).toBe("ty");

    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("type:");
    expect(readDisplayFilterQuery()).toBe("");

    const valueList = within(panel).getByTestId("display-filter-suggestions");
    const flacOption = within(valueList).getByRole("option", {
      name: /flac/,
    });
    expect(flacOption).toBeTruthy();
    fireEvent.mouseDown(flacOption);
    fireEvent.click(flacOption);
    expect(input.value).toBe("type:flac");
    expect(readDisplayFilterQuery()).toBe("type:flac");

    fireEvent.keyDown(input, { key: "Escape" });
    expect(
      within(panel).queryByTestId("display-filter-suggestions"),
    ).toBeNull();
    expect(openPanelExists()).toBe(true);
  });

  it("offers field-prefix and vi alias suggestions without applying the pending field token", () => {
    localeState.language = "vi";
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    input.focus();

    fireEvent.change(input, { target: { value: "lo" } });
    const list = within(panel).getByTestId("display-filter-suggestions");
    expect(within(list).getByRole("option", { name: /loai:/ })).toBeTruthy();

    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("loai:");
    expect(readDisplayFilterQuery()).toBe("");

    fireEvent.change(input, { target: { value: "loai:flac" } });
    expect(readDisplayFilterQuery()).toBe("type:flac");
    expect(input.value).toBe("loai:flac");
  });

  it("updates suggestions per character, caps at 10 rows and supports ArrowDown+Enter commit", () => {
    vi.useFakeTimers();
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    input.focus();

    fireEvent.change(input, { target: { value: "ty" } });
    const fieldList = within(panel).getByTestId("display-filter-suggestions");
    const typeOption = within(fieldList).getByRole("option", {
      name: /type:/,
    });
    expect(
      within(typeOption).getByTestId("filter-suggestion-highlight").textContent,
    ).toBe("ty");

    fireEvent.change(input, { target: { value: "type:" } });
    const fullList = within(panel).getByTestId("display-filter-suggestions");
    const options = within(fullList).getAllByRole("option");
    expect(options).toHaveLength(10);
    expect(fullList.className).toContain("overflow-hidden");
    expect(fullList.className).not.toContain("overflow-y-auto");
    expect(options[0]?.textContent).toContain("audio");
    expect(options[1]?.textContent).toContain("video");
    expect(readDisplayFilterQuery()).toBe("");

    expect(input.getAttribute("aria-activedescendant")).toBe(options[0]?.id);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(options[1]?.id);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("type:video");
    expect(readDisplayFilterQuery()).toBe("type:video");
    vi.useRealTimers();
  });

  it("shows concise field-syntax guidance for plain text and relies on existing P1 errors, never generic Invalid value", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.change(input, { target: { value: "hello" } });
    expect(readDisplayFilterQuery()).toBe("");
    expect(
      within(panel).getByTestId("display-filter-guidance").textContent,
    ).toBe(en.filters.errors.condition_only_hint);
    expect(panel.textContent).not.toContain("Invalid value");

    fireEvent.change(input, { target: { value: "bogus:1" } });
    expect(readDisplayFilterQuery()).toBe("");
    expect(
      within(panel).getByTestId("display-filter-errors").textContent,
    ).toContain(en.filters.errors.unknown_field);
    expect(panel.textContent).not.toContain("Invalid value");
  });
});

describe("display filter error placement, persistence and blocked fields (owner 2026-12-22)", () => {
  const BLOCKED_EN = en.filters.errors.check_highlighted_field;
  const BLOCKED_VI = viLocale.filters.errors.check_highlighted_field;

  it("renders the error line directly under the input (no box/border) and suggestions below the error line", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "type:flc" } });

    const errors = within(panel).getByTestId("display-filter-errors");
    expect(errors.parentElement).toBe(input.parentElement);
    expect(
      input.compareDocumentPosition(errors) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(errors.className).not.toMatch(/\b(border|rounded|shadow)\b/);
    expect(errors.className).not.toContain("bg-");
    expect(errors.className).toContain("text-red-600");
    const line = within(panel).getByTestId("display-filter-error");
    expect(line.className).not.toMatch(/border|rounded|bg-|truncate/);

    const suggestions = within(panel).getByTestId("display-filter-suggestions");
    expect(
      errors.compareDocumentPosition(suggestions) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const wrapper = suggestions.parentElement;
    expect(wrapper?.className).toContain("top-full");
    expect(wrapper?.contains(errors)).toBe(false);
    expect(wrapper?.parentElement).toBe(input.parentElement);
  });

  it("renders the missing-value error as a red unboxed line directly under the input, not a boxed bar", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.change(input, { target: { value: "type:" } });
    const errors = within(panel).getByTestId("display-filter-errors");
    expect(errors.textContent).toBe(en.filters.errors.missing_value);
    expect(errors.className).not.toMatch(/\b(border|rounded|shadow)\b/);
    expect(errors.className).not.toContain("bg-");
    expect(errors.parentElement).toBe(input.parentElement);
    expect(
      panel.querySelector('[data-testid="search-filter-errors"]'),
    ).toBeNull();
  });

  it("blocks adding a new field for exactly 4000ms while the display error exists", () => {
    vi.useFakeTimers();
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    expect(errorLines(panel)[0]?.textContent).toBe("Did you mean `size:50mb`?");

    fireEvent.change(input, { target: { value: "type:50mb size:10mb" } });
    expect(input.value).toBe("type:50mb");
    expect(readDisplayFilterQuery()).toBe("type:50mb");
    expect(errorLines(panel).map((line) => line.textContent)).toEqual([
      BLOCKED_EN,
    ]);
    expect(wavyTokens(panel)).toEqual(["50mb"]);

    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(errorLines(panel)[0]?.textContent).toBe("Did you mean `size:50mb`?");
    vi.useRealTimers();
  });

  it("blocks choosing a field from the dropdown and restores the error after 4s", () => {
    vi.useFakeTimers();
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    const { menu } = openFieldMenu(panel);
    fireEvent.click(
      within(menu).getByRole("button", {
        name: new RegExp(en.filters.fields.size.label),
      }),
    );
    expect(input.value).toBe("type:50mb");
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(errorLines(panel)[0]?.textContent).toBe("Did you mean `size:50mb`?");
    vi.useRealTimers();
  });

  it("blocks picking a new-field suggestion by click or Tab while the display error exists", () => {
    vi.useFakeTimers();
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "type:50mb s" } });
    const list = within(panel).getByTestId("display-filter-suggestions");
    const sizeOption = within(list).getByRole("option", { name: /size:/ });
    fireEvent.mouseDown(sizeOption);
    fireEvent.click(sizeOption);
    expect(input.value).toBe("type:50mb s");
    expect(readDisplayFilterQuery()).toBe("type:50mb");
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("type:50mb s");
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);

    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(errorLines(panel)[0]?.textContent).toBe("Did you mean `size:50mb`?");
    vi.useRealTimers();
  });

  it("allows editing/deleting the invalid display token and adding fields once fixed", () => {
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );

    fireEvent.change(input, { target: { value: "size:50mb" } });
    expect(input.value).toBe("size:50mb");
    expect(readDisplayFilterQuery()).toBe("size:52428800");
    expect(errorLines(panel)).toHaveLength(0);

    fireEvent.change(input, { target: { value: "size:50mb type:flac" } });
    expect(input.value).toBe("size:50mb type:flac");
    expect(readDisplayFilterQuery()).toBe("size:52428800 type:flac");
  });

  it("Tab on a wrong field fixes only the field part and lands at the value part", () => {
    writeDisplayFilterQuery("siz:10mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    input.focus();
    expect(wavyTokens(panel)).toEqual(["siz"]);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("size:10mb");
    expect(input.selectionStart).toBe("size:".length);
  });

  it("Tab on an invalid date component replaces the whole token and lands after the field colon", () => {
    writeDisplayFilterQuery("modified:32/01/2026");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    input.focus();
    expect(wavyTokens(panel)).toEqual(["32"]);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("modified:31/01/2026");
    expect(input.selectionStart).toBe("modified:".length);
  });

  it("restarts the display blocked-field timer, resets on error change, uses vi copy and cleans up on unmount", () => {
    vi.useFakeTimers();
    writeDisplayFilterQuery("type:50mb");
    const { unmount } = render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.change(input, { target: { value: "type:50mb size:10mb" } });
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    fireEvent.change(input, { target: { value: "type:50mb size:10mb" } });
    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(errorLines(panel)[0]?.textContent).toBe("Did you mean `size:50mb`?");

    // Error change resets the blocked notice immediately.
    fireEvent.change(input, { target: { value: "type:50mb size:10mb" } });
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);
    fireEvent.change(input, { target: { value: "type:500mb" } });
    expect(errorLines(panel)[0]?.textContent).toBe(
      "Did you mean `size:500mb`?",
    );
    fireEvent.change(input, { target: { value: "type:50mb size:10mb" } });
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_EN);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("uses the vi blocked-field message in the display input", () => {
    vi.useFakeTimers();
    localeState.language = "vi";
    writeDisplayFilterQuery("type:50mb");
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.change(input, { target: { value: "type:50mb size:10mb" } });
    expect(errorLines(panel)[0]?.textContent).toBe(BLOCKED_VI);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(errorLines(panel)[0]?.textContent).toBe(
      "Có phải ý bạn là `size:50mb`?",
    );
    vi.useRealTimers();
  });
});

function openPanelExists(): boolean {
  return (
    screen.queryByRole("dialog", {
      name: localeResource().search.settings_title,
    }) !== null
  );
}
