// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { SearchSettingsPanel } from "./SearchSettingsPanel";
import { useAuthStore } from "../../../store/authStore";
import {
  SEARCH_SOURCES_KEY,
  readSearchSources,
} from "../../../utils/searchSources";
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

function renderPanel(): HTMLElement {
  render(
    <SearchSettingsPanel
      searchMode="global"
      onSelectSearchMode={vi.fn()}
      triggerRef={{ current: null }}
      onClose={vi.fn()}
    />,
  );
  return screen.getByTestId("search-settings-panel");
}

function toggle(panel: HTMLElement, key: "web" | "drive" | "telegram") {
  return within(panel).getByTestId<HTMLInputElement>(
    `search-source-toggle-${key}`,
  );
}

beforeEach(() => {
  localStorage.clear();
  localeState.language = "en";
  useAuthStore.setState({ googleConnected: false, telegramConnected: false });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  localeState.language = "en";
  useAuthStore.setState({ googleConnected: false, telegramConnected: false });
});

describe("SearchSettingsPanel search sources", () => {
  it("renders the Search sources section with Web, Drive and Telegram toggles and defaults", () => {
    const panel = renderPanel();
    const section = within(panel).getByTestId(
      "search-settings-sources-section",
    );
    const heading = within(section).getByText(en.search.settings_sources);
    expect(heading.tagName).toBe("H3");

    const web = toggle(panel, "web");
    const drive = toggle(panel, "drive");
    const telegram = toggle(panel, "telegram");

    expect(web.checked).toBe(true);
    expect(drive.checked).toBe(false);
    expect(telegram.checked).toBe(false);

    expect(web.disabled).toBe(false);
    expect(drive.disabled).toBe(true);
    expect(telegram.disabled).toBe(true);

    expect(
      within(panel).getByTestId("search-source-reason-drive").textContent,
    ).toBe(en.search.source_drive_disabled);
    expect(
      within(panel).getByTestId("search-source-reason-telegram").textContent,
    ).toBe(en.search.source_telegram_disabled);
    expect(drive.getAttribute("aria-describedby")).toBe(
      "search-source-reason-drive",
    );
    expect(telegram.getAttribute("aria-describedby")).toBe(
      "search-source-reason-telegram",
    );
  });

  it("toggles Web and persists the versioned model; disconnected Drive/Telegram cannot be enabled", () => {
    const panel = renderPanel();
    const web = toggle(panel, "web");
    fireEvent.click(web);
    expect(web.checked).toBe(false);
    expect(readSearchSources()).toEqual({
      web: false,
      drive: false,
      telegram: false,
    });
    expect(JSON.parse(localStorage.getItem(SEARCH_SOURCES_KEY) ?? "")).toEqual({
      version: 1,
      web: false,
      drive: false,
      telegram: false,
    });

    fireEvent.click(toggle(panel, "drive"));
    fireEvent.click(toggle(panel, "telegram"));
    expect(readSearchSources()).toEqual({
      web: false,
      drive: false,
      telegram: false,
    });
    expect(localStorage.getItem(SEARCH_SOURCES_KEY)).toBe(
      JSON.stringify({
        version: 1,
        web: false,
        drive: false,
        telegram: false,
      }),
    );
  });

  it("enables Drive and Telegram toggles when connected and persists each change", () => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: true });
    const panel = renderPanel();
    const drive = toggle(panel, "drive");
    const telegram = toggle(panel, "telegram");
    expect(drive.disabled).toBe(false);
    expect(telegram.disabled).toBe(false);
    expect(
      within(panel).queryByTestId("search-source-reason-drive"),
    ).toBeNull();
    expect(
      within(panel).queryByTestId("search-source-reason-telegram"),
    ).toBeNull();

    fireEvent.click(drive);
    expect(readSearchSources()).toEqual({
      web: true,
      drive: true,
      telegram: false,
    });
    fireEvent.click(telegram);
    expect(readSearchSources()).toEqual({
      web: true,
      drive: true,
      telegram: true,
    });
    fireEvent.click(drive);
    expect(readSearchSources()).toEqual({
      web: true,
      drive: false,
      telegram: true,
    });
  });

  it("uses vi labels and disabled reasons when the UI language is vi", () => {
    localeState.language = "vi";
    const panel = renderPanel();
    expect(
      within(panel).getByText(viLocale.search.settings_sources),
    ).toBeTruthy();
    expect(
      within(panel).getByTestId("search-source-reason-drive").textContent,
    ).toBe(viLocale.search.source_drive_disabled);
    expect(
      within(panel).getByTestId("search-source-reason-telegram").textContent,
    ).toBe(viLocale.search.source_telegram_disabled);
  });
});
