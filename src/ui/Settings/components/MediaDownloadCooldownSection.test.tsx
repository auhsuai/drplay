// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../locales/en/translation.json";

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
        if (typeof options === "object") {
          return resolved.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
            String(options[name] ?? `{{${name}}}`),
          );
        }
        return resolved;
      },
    }),
  };
});

vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));

import {
  getMediaDownloadCooldownConfig,
  setMediaDownloadCooldown,
} from "../../../utils/mediaDownloadCooldown";
import {
  HHPANDA_GATE_ENABLED_KEY,
  MEDIA_DOWNLOAD_COOLDOWN_KEY,
} from "../../../utils/storageKeys";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { MediaDownloadCooldownSection } from "./MediaDownloadCooldownSection";
import { UploadSettingsSection } from "./UploadSettingsSection";

function mountWithGate(enabled: boolean): void {
  if (enabled) localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
  render(<MediaDownloadCooldownSection />);
}

function trigger(): HTMLElement {
  return screen.getByRole("button", {
    name: en.settings.media_download_cooldown_label,
  });
}

function pick(label: string): void {
  fireEvent.click(trigger());
  fireEvent.click(screen.getByRole("button", { name: label }));
}

function input(): HTMLInputElement {
  return screen.getByLabelText(
    en.settings.media_download_cooldown_input_label,
  );
}

function tickSeconds(seconds: number): void {
  act(() => {
    vi.advanceTimersByTime(seconds * 1000);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

describe("MediaDownloadCooldownSection — gate visibility", () => {
  it("renders nothing when the HHPanda gate is off (including never entered)", () => {
    render(<MediaDownloadCooldownSection />);

    expect(screen.queryByTestId("media-download-cooldown-section")).toBeNull();
    expect(screen.queryByText(en.settings.media_download_cooldown_section)).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: en.settings.media_download_cooldown_label,
      }),
    ).toBeNull();
  });

  it("renders the section heading, description and default random selection when the gate is on", () => {
    mountWithGate(true);

    expect(screen.getByTestId("media-download-cooldown-section")).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        name: en.settings.media_download_cooldown_section,
      }),
    ).toBeTruthy();
    expect(screen.getByText(en.settings.media_download_cooldown_desc)).toBeTruthy();
    expect(screen.getByText(en.settings.media_download_cooldown_label)).toBeTruthy();
    expect(trigger().textContent).toContain(
      en.settings.media_download_cooldown_random,
    );
  });

  it("shows and hides reactively when the gate toggles, without losing the stored setting", () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    setMediaDownloadCooldown({ mode: "custom", minSecs: 12.5, maxSecs: 30.5 });
    render(<MediaDownloadCooldownSection />);
    expect(screen.getByTestId("media-download-cooldown-section")).toBeTruthy();

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(screen.queryByTestId("media-download-cooldown-section")).toBeNull();
    // Hiding the UI must never delete the stored/synced preference.
    expect(localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY)).not.toBeNull();
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 12.5,
      maxSecs: 30.5,
    });

    act(() => {
      setHhpandaGateEnabled(true);
    });
    expect(screen.getByTestId("media-download-cooldown-section")).toBeTruthy();
    expect(trigger().textContent).toContain(
      en.settings.media_download_cooldown_custom,
    );
    expect(input().value).toBe("12.5-30.5");
  });

  it("closes an open warning dialog when the gate turns off", () => {
    mountWithGate(true);
    pick(en.settings.media_download_cooldown_off);
    expect(
      screen.getByRole("dialog", {
        name: en.settings.media_download_cooldown_warning_title,
      }),
    ).toBeTruthy();

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getMediaDownloadCooldownConfig()).toEqual({ mode: "random" });
  });

  it("keeps the rest of UploadSettingsSection visible when the gate is off and adds the section when on", () => {
    localStorage.setItem("drplay_download_path", "");
    render(<UploadSettingsSection />);
    expect(
      screen.getByText(en.settings.upload_conflict_label),
    ).toBeTruthy();
    expect(screen.queryByTestId("media-download-cooldown-section")).toBeNull();

    act(() => {
      setHhpandaGateEnabled(true);
    });
    expect(screen.getByTestId("media-download-cooldown-section")).toBeTruthy();
    expect(
      screen.getByText(en.settings.upload_conflict_label),
    ).toBeTruthy();
  });
});

describe("MediaDownloadCooldownSection — dropdown + custom input", () => {
  beforeEach(() => {
    mountWithGate(true);
  });

  it("offers exactly the three cooldown modes with their labels", () => {
    fireEvent.click(trigger());

    expect(
      screen.getByRole("button", {
        name: en.settings.media_download_cooldown_random,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: en.settings.media_download_cooldown_custom,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: en.settings.media_download_cooldown_off,
      }),
    ).toBeTruthy();
  });

  it("reveals the input only after choosing custom, with placeholder and helper copy", () => {
    expect(screen.queryByLabelText(en.settings.media_download_cooldown_input_label)).toBeNull();

    pick(en.settings.media_download_cooldown_custom);

    const field = input();
    expect(field.placeholder).toBe(
      en.settings.media_download_cooldown_placeholder,
    );
    expect(screen.getByText(en.settings.media_download_cooldown_helper)).toBeTruthy();
    expect(trigger().textContent).toContain(
      en.settings.media_download_cooldown_custom,
    );
    // No value has been entered yet: the persisted setting stays the safe default.
    expect(getMediaDownloadCooldownConfig()).toEqual({ mode: "random" });
    expect(screen.queryByTestId("media-download-cooldown-error")).toBeNull();
  });

  it("saves a fixed number and decimal ranges as soon as the input is valid", () => {
    pick(en.settings.media_download_cooldown_custom);

    fireEvent.change(input(), { target: { value: "25" } });
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 25,
      maxSecs: 25,
    });
    expect(screen.queryByTestId("media-download-cooldown-error")).toBeNull();
    expect(input().getAttribute("aria-invalid")).toBe("false");

    fireEvent.change(input(), { target: { value: "12.5-30.5" } });
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 12.5,
      maxSecs: 30.5,
    });

    fireEvent.change(input(), { target: { value: "10-25" } });
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 10,
      maxSecs: 25,
    });
  });

  it.each([
    ["empty", ""],
    ["negative", "-5"],
    ["reversed range", "30-10"],
    ["garbage", "abc"],
    ["above limit", "3601"],
    ["dangling range", "12.5-"],
  ])("shows an inline error and keeps the last good value for %s input", (_label, raw) => {
    pick(en.settings.media_download_cooldown_custom);
    fireEvent.change(input(), { target: { value: "10-25" } });

    fireEvent.change(input(), { target: { value: raw } });

    const error = screen.getByTestId("media-download-cooldown-error");
    expect(error.textContent).toBe(en.settings.media_download_cooldown_invalid);
    expect(error.getAttribute("role")).toBe("alert");
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(input().getAttribute("aria-describedby")).toContain(error.id);
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 10,
      maxSecs: 25,
    });
  });

  it("prefills the input from a stored custom value on mount and reflects external updates", () => {
    cleanup();
    setMediaDownloadCooldown({ mode: "custom", minSecs: 12.5, maxSecs: 30.5 });
    render(<MediaDownloadCooldownSection />);
    expect(input().value).toBe("12.5-30.5");

    act(() => {
      setMediaDownloadCooldown({ mode: "custom", minSecs: 20.5, maxSecs: 20.5 });
    });
    expect(input().value).toBe("20.5");
    expect(screen.queryByTestId("media-download-cooldown-error")).toBeNull();
  });

  it("persists random immediately and hides the custom input", () => {
    pick(en.settings.media_download_cooldown_custom);
    fireEvent.change(input(), { target: { value: "12.5-30.5" } });

    pick(en.settings.media_download_cooldown_random);

    expect(getMediaDownloadCooldownConfig()).toEqual({ mode: "random" });
    expect(screen.queryByLabelText(en.settings.media_download_cooldown_input_label)).toBeNull();
    expect(trigger().textContent).toContain(
      en.settings.media_download_cooldown_random,
    );
  });
});

describe("MediaDownloadCooldownSection — turning the cooldown off", () => {
  beforeEach(() => {
    mountWithGate(true);
  });

  function warningDialog(): HTMLElement {
    return screen.getByRole("dialog", {
      name: en.settings.media_download_cooldown_warning_title,
    });
  }

  function confirmLabel(remaining?: number): string {
    return remaining === undefined
      ? en.settings.media_download_cooldown_warning_confirm
      : `${en.settings.media_download_cooldown_warning_confirm} (${String(remaining)})`;
  }

  it("opens the shared 5s countdown dialog, keeps the old choice on cancel, and never updates storage", () => {
    setMediaDownloadCooldown({ mode: "custom", minSecs: 10, maxSecs: 25 });
    cleanup();
    render(<MediaDownloadCooldownSection />);

    pick(en.settings.media_download_cooldown_off);

    warningDialog();
    expect(screen.getByText(en.settings.media_download_cooldown_warning_body)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: confirmLabel(5) }),
    ).toBeDisabled();
    expect(trigger().textContent).toContain(
      en.settings.media_download_cooldown_custom,
    );
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 10,
      maxSecs: 25,
    });

    const cancel = screen.getByRole("button", {
      name: en.settings.media_download_cooldown_warning_cancel,
    });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 10,
      maxSecs: 25,
    });
    expect(trigger().textContent).toContain(
      en.settings.media_download_cooldown_custom,
    );
  });

  it("counts down 5 seconds on the brand-primary confirm button and only applies off after it reaches 0", () => {
    pick(en.settings.media_download_cooldown_off);

    for (const remaining of [5, 4, 3, 2, 1]) {
      const confirm = screen.getByRole("button", {
        name: confirmLabel(remaining),
      });
      expect(confirm).toBeDisabled();
      fireEvent.click(confirm);
      expect(getMediaDownloadCooldownConfig()).toEqual({ mode: "random" });
      if (remaining > 1) tickSeconds(1);
    }

    tickSeconds(1);
    const ready = screen.getByRole("button", { name: confirmLabel() });
    expect(ready).toBeEnabled();
    const classes = ready.className.split(" ");
    expect(classes).toContain("bg-brand-primary");
    expect(classes).toContain("hover:bg-brand-hover");
    expect(classes).toContain("text-white");
    expect(classes).not.toContain("bg-red-500");
    expect(classes).not.toContain("hover:bg-red-600");

    fireEvent.click(ready);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getMediaDownloadCooldownConfig()).toEqual({ mode: "off" });
    expect(trigger().textContent).toContain(
      en.settings.media_download_cooldown_off,
    );
    expect(
      JSON.parse(localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY) ?? "null"),
    ).toEqual({ mode: "off" });
  });

  it("uses the brand-primary colour for the warning confirm button from the start", () => {
    pick(en.settings.media_download_cooldown_off);

    const confirm = screen.getByRole("button", { name: confirmLabel(5) });
    const classes = confirm.className.split(" ");
    expect(classes).toContain("bg-brand-primary");
    expect(classes).toContain("hover:bg-brand-hover");
    expect(classes).not.toContain("bg-red-500");
    expect(classes).not.toContain("bg-red-600");
  });
});
