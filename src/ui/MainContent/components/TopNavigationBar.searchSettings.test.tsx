// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { FIELD_DEFS } from "../../../search/filters";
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

const EN_SETTINGS_TITLE = en.search.settings_title;

function openPanel(): HTMLElement {
  fireEvent.click(screen.getByTestId("search-settings-trigger"));
  return screen.getByRole("dialog", { name: EN_SETTINGS_TITLE });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localeState.language = "en";
});

describe("Search settings panel sections (P4)", () => {
  it("DISPLAY heading is directly followed by the real display-filter controls inside the scrollable panel", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();

    const section = within(panel).getByTestId(
      "search-settings-display-section",
    );
    const heading = within(section).getByText(en.search.settings_display);
    expect(heading.tagName).toBe("H3");
    // No empty "DISPLAY" heading: the controls are the heading's next sibling.
    const controls = heading.nextElementSibling;
    expect(controls?.getAttribute("data-testid")).toBe(
      "search-settings-display-controls",
    );
    expect(
      controls?.querySelector('[data-testid="display-filter-input"]'),
    ).not.toBeNull();
    expect(
      controls?.querySelector('[data-testid="search-settings-display-slot"]'),
    ).toBeNull();
    // Panel scrolls so the display section stays reachable.
    expect(panel.className).toContain("overflow-y-auto");
    expect(panel.className).toContain("max-h-[80vh]");
  });

  it("renders mode radios, advanced filter input, display controls and filter lookup", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();

    expect(
      within(panel).getByRole("radiogroup", {
        name: en.search.settings_mode,
      }),
    ).toBeTruthy();
    expect(
      within(panel).getByLabelText(en.search.settings_advanced),
    ).toBeTruthy();
    expect(within(panel).getByText(en.search.settings_display)).toBeTruthy();
    expect(within(panel).getByText(en.search.settings_lookup)).toBeTruthy();

    const displayControls = within(panel).getByTestId(
      "search-settings-display-controls",
    );
    expect(
      displayControls.querySelector('[data-testid="display-filter-input"]'),
    ).not.toBeNull();
    expect(within(panel).getByTestId("search-settings-lookup")).toBeTruthy();
  });

  it("advanced filter input is two-way bound to the shared search query and has a clear action", () => {
    const onSearchChange = vi.fn();
    const { rerender } = render(
      <TopNavigationBar
        {...makeProps({ searchQuery: "alpha", onSearchChange })}
      />,
    );
    const panel = openPanel();
    const filterInput = within(panel).getByLabelText<HTMLInputElement>(
      en.search.settings_advanced,
    );
    expect(filterInput.value).toBe("alpha");

    fireEvent.change(filterInput, {
      target: { value: "alpha type:flac size:>10mb" },
    });
    expect(onSearchChange).toHaveBeenLastCalledWith(
      "alpha type:flac size:>10mb",
    );

    fireEvent.click(
      within(panel).getByRole("button", { name: en.common.clear_search }),
    );
    expect(onSearchChange).toHaveBeenLastCalledWith("");

    // Reverse direction: external query changes (search box) flow into the panel.
    rerender(
      <TopNavigationBar
        {...makeProps({ searchQuery: "beta artist:abc", onSearchChange })}
      />,
    );
    expect(
      within(
        screen.getByRole("dialog", { name: EN_SETTINGS_TITLE }),
      ).getByLabelText<HTMLInputElement>(en.search.settings_advanced).value,
    ).toBe("beta artist:abc");

    rerender(
      <TopNavigationBar {...makeProps({ searchQuery: "", onSearchChange })} />,
    );
    const reopenedPanel = screen.getByRole("dialog", {
      name: EN_SETTINGS_TITLE,
    });
    expect(
      within(reopenedPanel).getByLabelText<HTMLInputElement>(
        en.search.settings_advanced,
      ).value,
    ).toBe("");
    expect(
      within(reopenedPanel).queryByRole("button", {
        name: en.common.clear_search,
      }),
    ).toBeNull();
  });

  it("Escape closes the panel, returns focus to the gear and does not leak to page key handlers", () => {
    const windowBubble = vi.fn();
    window.addEventListener("keydown", windowBubble);
    try {
      render(<TopNavigationBar {...makeProps()} />);
      const trigger = screen.getByTestId("search-settings-trigger");
      const panel = openPanel();
      const filterInput = within(panel).getByLabelText(
        en.search.settings_advanced,
      );
      filterInput.focus();
      expect(document.activeElement).toBe(filterInput);

      fireEvent.keyDown(filterInput, { key: "Escape" });

      expect(
        screen.queryByRole("dialog", { name: EN_SETTINGS_TITLE }),
      ).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(windowBubble).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", windowBubble);
    }
  });

  it("filter lookup lists every FIELD_DEFS type with localized label, aliases and 2-3 examples (en)", () => {
    render(<TopNavigationBar {...makeProps()} />);
    const panel = openPanel();

    for (const def of FIELD_DEFS) {
      const row = within(panel).getByTestId(`filter-lookup-${def.id}`);
      expect(row.textContent).toContain(en.filters.fields[def.id].label);
      expect(row.textContent).toContain(def.aliases.en[0] ?? "");
      const examples = Array.from(row.querySelectorAll("code")).map(
        (code) => code.textContent,
      );
      expect(examples.length, `examples for ${def.id}`).toBeGreaterThanOrEqual(
        2,
      );
      expect(examples.length).toBeLessThanOrEqual(3);
    }

    const typeExamples = Array.from(
      within(panel).getByTestId("filter-lookup-type").querySelectorAll("code"),
    ).map((code) => code.textContent);
    expect(typeExamples).toContain("type:flac");
    expect(typeExamples).toContain("type:audio");
    expect(typeExamples).toContain("type:video");

    const sizeRow = within(panel).getByTestId("filter-lookup-size");
    expect(sizeRow.textContent).toContain("size:10mb-100mb");
    expect(sizeRow.textContent).not.toContain("dungluong");
    expect(
      within(panel).getByTestId("filter-lookup-artist").textContent,
    ).toContain('artist:"Son Tung"');
  });

  it("filter lookup uses the Vietnamese aliases, labels and example conditions when the UI language is vi", () => {
    localeState.language = "vi";
    render(<TopNavigationBar {...makeProps()} />);
    fireEvent.click(screen.getByTestId("search-settings-trigger"));
    const panel = screen.getByRole("dialog", {
      name: viLocale.search.settings_title,
    });

    const typeRow = within(panel).getByTestId("filter-lookup-type");
    expect(typeRow.textContent).toContain(viLocale.filters.fields.type.label);
    expect(typeRow.textContent).toContain("loai");
    expect(typeRow.textContent).toContain("dinhdang");
    const examples = Array.from(typeRow.querySelectorAll("code")).map(
      (code) => code.textContent,
    );
    expect(examples).toContain("loai:flac");
    expect(examples).toContain("loai:audio");
    expect(examples).toContain("loai:video");
    expect(
      within(panel).getByTestId("filter-lookup-size").textContent,
    ).toContain("dungluong:10mb-100mb");
    expect(
      within(panel).getByText(viLocale.search.settings_lookup),
    ).toBeTruthy();
  });

  it("omnibox Enter on the search input still calls onSearchEnter while the panel is open", () => {
    const onSearchEnter = vi.fn(() => true);
    render(
      <TopNavigationBar
        {...makeProps({ searchQuery: "song", onSearchEnter })}
      />,
    );
    openPanel();
    const input = screen.getByRole("textbox", {
      name: en.omnibox.placeholder,
    });
    input.focus();

    const notCancelled = fireEvent.keyDown(input, { key: "Enter" });

    expect(onSearchEnter).toHaveBeenCalledTimes(1);
    expect(notCancelled).toBe(false);
  });
});

describe("Gear temporary mode icon micro-interaction (P4)", () => {
  function renderBar(mode: SearchMode, overrides: Partial<TopNavProps> = {}) {
    return render(
      <TopNavigationBar {...makeProps({ searchMode: mode, ...overrides })} />,
    );
  }

  function rerenderMode(
    rerender: ReturnType<typeof render>["rerender"],
    mode: SearchMode,
    overrides: Partial<TopNavProps> = {},
  ) {
    rerender(
      <TopNavigationBar {...makeProps({ searchMode: mode, ...overrides })} />,
    );
  }

  it("shows the new mode icon immediately, holds 1.4s, fades 150ms, then returns to the gear", () => {
    vi.useFakeTimers();
    const { rerender, unmount } = renderBar("global");
    expect(document.querySelector(".lucide-settings")).not.toBeNull();

    rerenderMode(rerender, "recursive");

    const temp = screen.getByTestId("search-settings-temp-mode");
    expect(temp.getAttribute("data-mode")).toBe("recursive");
    expect(temp.getAttribute("data-phase")).toBe("visible");
    expect(temp.className).toContain("search-mode-icon-enter");
    expect(document.querySelector(".lucide-settings")).toBeNull();
    expect(temp.querySelector('svg:not([class*="lucide"])')).not.toBeNull();

    const trigger = screen.getByTestId("search-settings-trigger");
    const expectedLabel = `${en.search.settings_title}: ${en.search.mode_recursive}`;
    expect(trigger.getAttribute("aria-label")).toBe(expectedLabel);
    expect(trigger.getAttribute("title")).toBe(expectedLabel);

    act(() => {
      vi.advanceTimersByTime(1399);
    });
    expect(
      screen
        .getByTestId("search-settings-temp-mode")
        .getAttribute("data-phase"),
    ).toBe("visible");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    const fading = screen.getByTestId("search-settings-temp-mode");
    expect(fading.getAttribute("data-phase")).toBe("fading");
    expect(fading.className).toContain("search-mode-icon-fading");
    // The gear is revealed underneath while the mode icon fades out.
    expect(document.querySelector(".lucide-settings")).not.toBeNull();
    expect(fading.getAttribute("data-mode")).toBe("recursive");

    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(screen.getByTestId("search-settings-temp-mode")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId("search-settings-temp-mode")).toBeNull();
    expect(document.querySelector(".lucide-settings")).not.toBeNull();
    expect(trigger.getAttribute("aria-label")).toBe(expectedLabel);
    unmount();
  });

  it("rapid Ctrl+D-mode changes switch straight to the newest mode, restart the hold and leave no queued animation", () => {
    vi.useFakeTimers();
    const { rerender } = renderBar("global");

    rerenderMode(rerender, "recursive");
    act(() => {
      vi.advanceTimersByTime(500);
    });
    rerenderMode(rerender, "folder");

    const temp = screen.getByTestId("search-settings-temp-mode");
    expect(temp.getAttribute("data-mode")).toBe("folder");
    expect(temp.getAttribute("data-phase")).toBe("visible");
    expect(temp.className).toContain("search-mode-icon-enter");
    expect(screen.getAllByTestId("search-settings-temp-mode")).toHaveLength(1);
    expect(document.querySelector(".lucide-settings")).toBeNull();
    const trigger = screen.getByTestId("search-settings-trigger");
    expect(trigger.getAttribute("aria-label")).toBe(
      `${en.search.settings_title}: ${en.search.mode_folder}`,
    );

    // 900ms later is 1400ms after the FIRST press but only 900ms after the
    // newest press: the hold must have restarted, so still visible.
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(
      screen.getByTestId("search-settings-temp-mode").getAttribute("data-mode"),
    ).toBe("folder");
    expect(
      screen
        .getByTestId("search-settings-temp-mode")
        .getAttribute("data-phase"),
    ).toBe("visible");
    expect(document.querySelector(".lucide-settings")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(
      screen
        .getByTestId("search-settings-temp-mode")
        .getAttribute("data-phase"),
    ).toBe("visible");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(
      screen
        .getByTestId("search-settings-temp-mode")
        .getAttribute("data-phase"),
    ).toBe("fading");

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByTestId("search-settings-temp-mode")).toBeNull();
    expect(document.querySelector(".lucide-settings")).not.toBeNull();
  });

  it("a press during the fade returns to the visible state for the newest mode without flickering to the gear", () => {
    vi.useFakeTimers();
    const { rerender } = renderBar("global");
    rerenderMode(rerender, "recursive");
    act(() => {
      vi.advanceTimersByTime(1450);
    });
    expect(
      screen
        .getByTestId("search-settings-temp-mode")
        .getAttribute("data-phase"),
    ).toBe("fading");

    rerenderMode(rerender, "global");
    const temp = screen.getByTestId("search-settings-temp-mode");
    expect(temp.getAttribute("data-mode")).toBe("global");
    expect(temp.getAttribute("data-phase")).toBe("visible");
    expect(temp.className).toContain("search-mode-icon-enter");
    expect(temp.querySelector(".lucide-globe")).not.toBeNull();
    expect(document.querySelector(".lucide-settings")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1399);
    });
    expect(
      screen
        .getByTestId("search-settings-temp-mode")
        .getAttribute("data-phase"),
    ).toBe("visible");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(
      screen
        .getByTestId("search-settings-temp-mode")
        .getAttribute("data-phase"),
    ).toBe("fading");
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByTestId("search-settings-temp-mode")).toBeNull();
    expect(document.querySelector(".lucide-settings")).not.toBeNull();
  });

  it("gear remains clickable during the temp state and opens the panel; aria/title still show the current mode", () => {
    vi.useFakeTimers();
    const onSelectSearchMode = vi.fn();
    const { rerender } = renderBar("global", { onSelectSearchMode });
    rerenderMode(rerender, "recursive", { onSelectSearchMode });

    expect(screen.getByTestId("search-settings-temp-mode")).toBeTruthy();
    const trigger = screen.getByTestId("search-settings-trigger");
    expect(trigger.getAttribute("aria-label")).toBe(
      `${en.search.settings_title}: ${en.search.mode_recursive}`,
    );
    expect(trigger.getAttribute("title")).toBe(
      `${en.search.settings_title}: ${en.search.mode_recursive}`,
    );

    fireEvent.click(trigger);
    const panel = screen.getByRole("dialog", { name: EN_SETTINGS_TITLE });
    expect(panel).toBeTruthy();
    // Temp icon stays during its window; the gear click was not swallowed.
    expect(screen.getByTestId("search-settings-temp-mode")).toBeTruthy();

    fireEvent.click(
      within(panel).getByRole("radio", {
        name: en.search.mode_folder,
      }),
    );
    expect(onSelectSearchMode).toHaveBeenCalledWith("folder");
  });

  it("prefers-reduced-motion uses the opacity-only class (no transform/scale animation)", () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    const { rerender } = renderBar("global");
    rerenderMode(rerender, "folder");

    const temp = screen.getByTestId("search-settings-temp-mode");
    expect(temp.className).toContain("search-mode-icon-enter-reduced");
    expect(temp.className.split(" ")).not.toContain("search-mode-icon-enter");

    act(() => {
      vi.advanceTimersByTime(1400);
    });
    const fading = screen.getByTestId("search-settings-temp-mode");
    expect(fading.className).toContain("search-mode-icon-fading");
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByTestId("search-settings-temp-mode")).toBeNull();
    expect(document.querySelector(".lucide-settings")).not.toBeNull();
  });

  it("cleans up pending timers on unmount (no state update after unmount)", () => {
    vi.useFakeTimers();
    const { rerender, unmount } = renderBar("global");
    rerenderMode(rerender, "recursive");
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => {
      act(() => {
        vi.advanceTimersByTime(2000);
      });
    }).not.toThrow();
  });
});
