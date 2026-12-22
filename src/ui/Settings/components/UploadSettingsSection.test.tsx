// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../locales/en/translation.json";
import { UPLOAD_CONFLICT_MODE_KEY } from "../../../utils/storageKeys";
import {
  UPLOAD_FAB_BEHAVIOR_STORAGE_KEY,
  UPLOAD_FAB_DISMISSED_STORAGE_KEY,
} from "../../../utils/uploadFabPosition";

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

  it("renders the conflict label and saved default without description copy", () => {
    render(<UploadSettingsSection />);

    expect(screen.getByText(en.settings.upload_conflict_label)).toBeTruthy();
    expect(screen.queryByTestId("upload-conflict-description")).toBeNull();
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

  it("renders every fixed choice with short labels", () => {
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
    expect({
      ask: en.settings.upload_conflict_ask,
      skip: en.settings.upload_conflict_skip,
      replace: en.settings.upload_conflict_replace,
      keepBoth: en.settings.upload_conflict_keep_both,
    }).toEqual({
      ask: "Ask each time",
      skip: "Skip",
      replace: "Replace",
      keepBoth: "Keep both",
    });
  });
});

describe("UploadSettingsSection floating upload button behaviour", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  function behaviorTrigger(): HTMLElement {
    return screen.getByRole("button", {
      name: en.settings.upload_fab_behavior_label,
    });
  }

  it("renders the label and default 'Drag' option without description copy", () => {
    render(<UploadSettingsSection />);

    expect(
      screen.getByText(en.settings.upload_fab_behavior_label),
    ).toBeTruthy();
    expect(behaviorTrigger().textContent).toContain(
      en.settings.upload_fab_behavior_free,
    );
  });

  it("offers the four behaviour modes with short labels", () => {
    render(<UploadSettingsSection />);
    fireEvent.click(behaviorTrigger());

    expect(
      screen.getByRole("button", {
        name: en.settings.upload_fab_behavior_left,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: en.settings.upload_fab_behavior_right,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: en.settings.upload_fab_behavior_free,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: en.settings.upload_fab_behavior_hidden,
      }),
    ).toBeTruthy();
    expect({
      left: en.settings.upload_fab_behavior_left,
      right: en.settings.upload_fab_behavior_right,
      free: en.settings.upload_fab_behavior_free,
      hidden: en.settings.upload_fab_behavior_hidden,
    }).toEqual({
      left: "Left",
      right: "Right",
      free: "Drag",
      hidden: "Hidden",
    });
  });

  it("persists a picked mode and shows it again after remount", () => {
    const { unmount } = render(<UploadSettingsSection />);

    fireEvent.click(behaviorTrigger());
    fireEvent.click(
      screen.getByRole("button", {
        name: en.settings.upload_fab_behavior_right,
      }),
    );

    expect(localStorage.getItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY)).toBe(
      "fixed-right",
    );
    expect(behaviorTrigger().textContent).toContain(
      en.settings.upload_fab_behavior_right,
    );

    unmount();
    render(<UploadSettingsSection />);
    expect(behaviorTrigger().textContent).toContain(
      en.settings.upload_fab_behavior_right,
    );
  });

  it("brings a footer-hidden FAB back by clearing the hidden flag when a non-hidden mode is picked", () => {
    localStorage.setItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY, "1");
    render(<UploadSettingsSection />);

    fireEvent.click(behaviorTrigger());
    fireEvent.click(
      screen.getByRole("button", {
        name: en.settings.upload_fab_behavior_hidden,
      }),
    );
    expect(localStorage.getItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY)).toBe(
      "hidden",
    );
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBe("1");

    fireEvent.click(behaviorTrigger());
    fireEvent.click(
      screen.getByRole("button", {
        name: en.settings.upload_fab_behavior_free,
      }),
    );
    expect(localStorage.getItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY)).toBe("free");
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBeNull();
  });
});
