// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../locales/en/translation.json";
import { UPLOAD_CONFLICT_MODE_KEY } from "../../../utils/storageKeys";

// react-i18next has no initialized instance in the node test env, so resolve
// keys against the real en resources (same mock as SettingsTab.test.tsx:21-52).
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
      t: (key: string, options?: Record<string, string | number> | string) => {
        const resolved =
          resolveKey(key) ?? (typeof options === "string" ? options : key);
        return resolved;
      },
    }),
  };
});

// The section reads the effective download path on mount; the Tauri dialog and
// the toast/error sinks are irrelevant for the copy under test.
vi.mock("../../../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn().mockResolvedValue(""),
  setCustomDownloadPath: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { UploadSettingsSection } from "./UploadSettingsSection";

describe("UploadSettingsSection copy", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("renders the section description right under its heading", () => {
    render(<UploadSettingsSection />);

    const heading = screen.getByRole("heading", {
      name: en.settings.uploads_section,
    });
    const description = screen.getByText(en.settings.uploads_desc);

    expect(description).toBeTruthy();
    // DOM order: the one-line description follows the heading, above the rows.
    expect(
      heading.compareDocumentPosition(description) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("UploadSettingsSection conflict mode", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  function conflictTrigger(): HTMLElement {
    return screen.getByRole("button", {
      name: en.settings.upload_conflict_label,
    });
  }

  it("renders the conflict label, visible auto-apply copy, and saved default", () => {
    render(<UploadSettingsSection />);

    expect(screen.getByText(en.settings.upload_conflict_label)).toBeTruthy();
    const description = screen.getByText(en.settings.upload_conflict_desc);
    expect(description).toBeTruthy();
    expect(description.className).not.toContain("hidden");
    expect(description.className).not.toContain("sr-only");
    expect(conflictTrigger().textContent).toContain(
      en.settings.upload_conflict_ask,
    );
    // The legacy stream/chunk/ram hints stay hidden.
    expect(screen.queryByText(en.settings.upload_streams_hint)).toBeNull();
    expect(screen.queryByText(en.settings.upload_chunk_size_hint)).toBeNull();
    expect(screen.queryByText(en.settings.upload_ram_hint)).toBeNull();
  });

  it("persists a picked mode and shows it again after remount", () => {
    const { unmount } = render(<UploadSettingsSection />);

    fireEvent.click(conflictTrigger());
    fireEvent.click(
      screen.getByRole("button", { name: en.settings.upload_conflict_replace }),
    );

    expect(localStorage.getItem(UPLOAD_CONFLICT_MODE_KEY)).toBe("replace");
    expect(conflictTrigger().textContent).toContain(
      en.settings.upload_conflict_replace,
    );

    unmount();
    render(<UploadSettingsSection />);
    expect(conflictTrigger().textContent).toContain(
      en.settings.upload_conflict_replace,
    );
  });

  it("renders every fixed choice with automatic wording", () => {
    render(<UploadSettingsSection />);
    fireEvent.click(conflictTrigger());

    expect(
      screen.getByRole("button", { name: en.settings.upload_conflict_skip }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.settings.upload_conflict_replace }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: en.settings.upload_conflict_keep_both,
      }),
    ).toBeTruthy();
    expect(en.settings.upload_conflict_skip.toLowerCase()).toContain(
      "automatically",
    );
    expect(en.settings.upload_conflict_replace.toLowerCase()).toContain(
      "automatically",
    );
    expect(en.settings.upload_conflict_keep_both.toLowerCase()).toContain(
      "automatically",
    );
  });
});
