// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../../../locales/en/translation.json";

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
  afterEach(() => {
    cleanup();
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
