// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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

function openPanel(): HTMLElement {
  fireEvent.click(screen.getByTestId("search-settings-trigger"));
  const title =
    localeState.language === "vi"
      ? viLocale.search.settings_title
      : en.search.settings_title;
  return screen.getByRole("dialog", { name: title });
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
  it("exposes every FIELD_DEFS field in the field selector with en aliases only", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const select = within(panel).getByTestId<HTMLSelectElement>(
      "display-filter-field-select",
    );
    const optionValues = Array.from(select.options)
      .map((option) => option.value)
      .filter((value) => value !== "");
    expect(optionValues).toEqual([...FIELD_IDS]);
    expect(optionValues).toHaveLength(FIELD_DEFS.length);

    for (const def of FIELD_DEFS) {
      const option = Array.from(select.options).find(
        (candidate) => candidate.value === def.id,
      );
      expect(option, `option for ${def.id}`).toBeDefined();
      const text = option?.textContent ?? "";
      expect(text).toContain(en.filters.fields[def.id].label);
      expect(text).toContain(def.aliases.en[0] ?? "");
      for (const viOnly of def.aliases.viExtra) {
        expect(text).not.toContain(viOnly);
      }
    }
  });

  it("switches the exposed aliases to the vi catalog when the language is vi", () => {
    localeState.language = "vi";
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const select = within(panel).getByTestId<HTMLSelectElement>(
      "display-filter-field-select",
    );
    for (const def of FIELD_DEFS) {
      const option = Array.from(select.options).find(
        (candidate) => candidate.value === def.id,
      );
      const text = option?.textContent ?? "";
      expect(text).toContain(viLocale.filters.fields[def.id].label);
      for (const alias of acceptedAliases(def.aliases, "vi")) {
        expect(text).toContain(alias);
      }
    }
    const typeOption = Array.from(select.options).find(
      (candidate) => candidate.value === "type",
    );
    expect(typeOption?.textContent).toContain("loai");
    expect(typeOption?.textContent).not.toContain("dinhdang · dinhdang");
  });

  it("selecting a field inserts its localized condition prefix and persists immediately", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();
    const select = within(panel).getByTestId<HTMLSelectElement>(
      "display-filter-field-select",
    );
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );

    fireEvent.change(select, { target: { value: "type" } });
    expect(input.value).toBe("type:");
    expect(readDisplayFilterQuery()).toBe("type:");

    fireEvent.change(select, { target: { value: "size" } });
    expect(input.value).toBe("type: size:");
    expect(JSON.parse(localStorage.getItem(DISPLAY_FILTER_KEY) ?? "")).toEqual({
      version: 1,
      query: "type: size:",
    });
  });

  it("persists typed conditions across remount, shows validation errors, and clears", () => {
    const first = render(<TopNavigationBar {...makeProps()} />);
    let panel = openPanel();
    const input = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    fireEvent.change(input, { target: { value: "type:flac" } });
    expect(readDisplayFilterQuery()).toBe("type:flac");

    fireEvent.change(input, { target: { value: "type:flac bogus:1" } });
    expect(readDisplayFilterQuery()).toBe("type:flac bogus:1");
    expect(within(panel).getByTestId("display-filter-errors")).toBeTruthy();
    expect(
      within(panel).getAllByTestId("display-filter-error").length,
    ).toBeGreaterThan(0);

    first.unmount();
    render(<TopNavigationBar {...makeProps()} />);
    panel = openPanel();
    const remountedInput = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    expect(remountedInput.value).toBe("type:flac bogus:1");

    fireEvent.click(within(panel).getByTestId("display-filter-clear"));
    expect(remountedInput.value).toBe("");
    expect(readDisplayFilterQuery()).toBe("");
    expect(within(panel).queryByTestId("display-filter-errors")).toBeNull();
  });

  it("keeps session search query and persistent display filter state separate", () => {
    const onSearchChange = vi.fn();
    writeDisplayFilterQuery("artist:abc");
    render(
      <TopNavigationBar
        {...makeProps({ searchQuery: "song", onSearchChange })}
      />,
    );
    const panel = openPanel();
    const displayInput = within(panel).getByTestId<HTMLInputElement>(
      "display-filter-input",
    );
    expect(displayInput.value).toBe("artist:abc");

    fireEvent.change(displayInput, { target: { value: "type:flac" } });
    expect(onSearchChange).not.toHaveBeenCalled();
    expect(readDisplayFilterQuery()).toBe("type:flac");

    const advanced = within(panel).getByLabelText<HTMLInputElement>(
      en.search.settings_advanced,
    );
    fireEvent.change(advanced, { target: { value: "artist:session" } });
    expect(onSearchChange).toHaveBeenLastCalledWith("artist:session");
    expect(readDisplayFilterQuery()).toBe("type:flac");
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
});
