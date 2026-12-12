// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { LibraryDisplaySection } from "./LibraryDisplaySection";
import en from "../../../locales/en/translation.json";
import { DISPLAY_SETTINGS_CHANGED_EVENT } from "../../../utils/displaySettings";

// Same i18n stub as SettingsTab.test.tsx: react-i18next has no initialized
// instance here, so keys resolve against the shipped English resources.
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
      t: (key: string) => resolveKey(key) ?? key,
    }),
  };
});

const RESUME_KEY = "drplay_resume_from_last_position";
const RECENT_FILES_KEY = "drplay_show_date_recent_files";
const RECENTLY_ADDED_KEY = "drplay_show_date_recently_added";
const MY_DRIVE_KEY = "drplay_show_date_my_drive";

describe("LibraryDisplaySection", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("renders the four display rows with their English accessible names, all checked by default", () => {
    render(<LibraryDisplaySection />);

    expect(screen.getByTestId("library-display-section")).toBeTruthy();

    const resume = screen.getByRole("checkbox", {
      name: en.settings.resume_on_play,
    });
    const recentFiles = screen.getByRole("checkbox", {
      name: en.settings.show_date_recent_files,
    });
    const recentlyAdded = screen.getByRole("checkbox", {
      name: en.settings.show_date_recently_added,
    });
    const myDrive = screen.getByRole("checkbox", {
      name: en.settings.show_date_my_drive,
    });

    for (const box of [resume, recentFiles, recentlyAdded, myDrive]) {
      expect(box).toBeChecked();
    }
  });

  it("renders exactly four checkboxes (Liked has no date column, so no toggle)", () => {
    render(<LibraryDisplaySection />);
    expect(screen.getAllByRole("checkbox")).toHaveLength(4);
  });

  it("writes 'false' for the Recent Files date column and unchecks it", () => {
    render(<LibraryDisplaySection />);

    const recentFiles = screen.getByRole("checkbox", {
      name: en.settings.show_date_recent_files,
    });
    fireEvent.click(recentFiles);

    expect(localStorage.getItem(RECENT_FILES_KEY)).toBe("false");
    expect(recentFiles).not.toBeChecked();
    // No bleed into the sibling keys.
    expect(localStorage.getItem(RECENTLY_ADDED_KEY)).toBeNull();
    expect(localStorage.getItem(MY_DRIVE_KEY)).toBeNull();
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("writes 'false' for the resume switch", () => {
    render(<LibraryDisplaySection />);

    fireEvent.click(
      screen.getByRole("checkbox", { name: en.settings.resume_on_play }),
    );

    expect(localStorage.getItem(RESUME_KEY)).toBe("false");
    expect(
      screen.getByRole("checkbox", { name: en.settings.resume_on_play }),
    ).not.toBeChecked();
  });

  it("mirrors a value flipped elsewhere (same-window change event)", () => {
    render(<LibraryDisplaySection />);

    expect(
      screen.getByRole("checkbox", { name: en.settings.show_date_my_drive }),
    ).toBeChecked();

    localStorage.setItem(MY_DRIVE_KEY, "false");
    act(() => {
      window.dispatchEvent(new Event(DISPLAY_SETTINGS_CHANGED_EVENT));
    });

    expect(
      screen.getByRole("checkbox", { name: en.settings.show_date_my_drive }),
    ).not.toBeChecked();
  });
});
