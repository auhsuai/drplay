// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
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
  getMediaDownloadSpeed,
  setMediaDownloadSpeed,
} from "../../../utils/mediaDownloadSpeed";
import {
  HHPANDA_GATE_ENABLED_KEY,
  MEDIA_DOWNLOAD_SPEED_KEY,
} from "../../../utils/storageKeys";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { MediaDownloadSpeedSection } from "./MediaDownloadSpeedSection";
import { UploadSettingsSection } from "./UploadSettingsSection";

function mountWithGate(enabled: boolean): void {
  if (enabled) localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
  render(<MediaDownloadSpeedSection />);
}

function trigger(): HTMLElement {
  return screen.getByRole("button", {
    name: en.settings.media_download_speed_label,
  });
}

function pick(label: string): void {
  fireEvent.click(trigger());
  fireEvent.click(screen.getByRole("button", { name: label }));
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("MediaDownloadSpeedSection — gate visibility", () => {
  it("renders nothing when the HHPanda gate is off", () => {
    render(<MediaDownloadSpeedSection />);

    expect(screen.queryByTestId("media-download-speed-section")).toBeNull();
  });

  it("renders the section with default medium and three speed options when the gate is on", () => {
    mountWithGate(true);

    expect(screen.getByTestId("media-download-speed-section")).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        name: en.settings.media_download_speed_section,
      }),
    ).toBeTruthy();
    expect(trigger().textContent).toContain(
      en.settings.media_download_speed_medium,
    );

    fireEvent.click(trigger());
    expect(
      screen.getByRole("button", {
        name: en.settings.media_download_speed_slow,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: en.settings.media_download_speed_medium,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: en.settings.media_download_speed_fast,
      }),
    ).toBeTruthy();
  });

  it("shows/hides reactively with the gate without losing the stored setting", () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    setMediaDownloadSpeed("slow");
    render(<MediaDownloadSpeedSection />);
    expect(screen.getByTestId("media-download-speed-section")).toBeTruthy();

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(screen.queryByTestId("media-download-speed-section")).toBeNull();
    expect(localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY)).not.toBeNull();
    expect(getMediaDownloadSpeed()).toBe("slow");

    act(() => {
      setHhpandaGateEnabled(true);
    });
    expect(screen.getByTestId("media-download-speed-section")).toBeTruthy();
    expect(trigger().textContent).toContain(
      en.settings.media_download_speed_slow,
    );
  });

  it("keeps the rest of UploadSettingsSection visible when the gate is off and adds the speed section when on", () => {
    localStorage.setItem("drplay_download_path", "");
    render(<UploadSettingsSection />);
    expect(screen.getByText(en.settings.upload_conflict_label)).toBeTruthy();
    expect(screen.queryByTestId("media-download-speed-section")).toBeNull();

    act(() => {
      setHhpandaGateEnabled(true);
    });
    expect(screen.getByTestId("media-download-speed-section")).toBeTruthy();
    expect(screen.getByText(en.settings.upload_conflict_label)).toBeTruthy();
  });
});

describe("MediaDownloadSpeedSection — slow/medium apply immediately", () => {
  beforeEach(() => {
    mountWithGate(true);
  });

  it("applies slow without a confirmation dialog and persists it", () => {
    pick(en.settings.media_download_speed_slow);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getMediaDownloadSpeed()).toBe("slow");
    expect(trigger().textContent).toContain(
      en.settings.media_download_speed_slow,
    );
    expect(
      JSON.parse(localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY) ?? "null"),
    ).toEqual({ speed: "slow" });
  });

  it("applies medium from slow without a confirmation dialog", () => {
    setMediaDownloadSpeed("slow");
    cleanup();
    render(<MediaDownloadSpeedSection />);

    pick(en.settings.media_download_speed_medium);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getMediaDownloadSpeed()).toBe("medium");
  });

  it("reflects external updates (cloud sync / another window)", () => {
    act(() => {
      setMediaDownloadSpeed("fast");
    });
    expect(trigger().textContent).toContain(
      en.settings.media_download_speed_fast,
    );
  });
});

describe("MediaDownloadSpeedSection — fast requires confirmation", () => {
  beforeEach(() => {
    mountWithGate(true);
  });

  function fastDialog(): HTMLElement {
    return screen.getByRole("dialog", {
      name: en.settings.media_download_speed_fast_warning_title,
    });
  }

  it("opens the risk dialog for fast and keeps the old speed on cancel without persisting", () => {
    setMediaDownloadSpeed("medium");
    cleanup();
    render(<MediaDownloadSpeedSection />);

    pick(en.settings.media_download_speed_fast);

    fastDialog();
    expect(
      screen.getByText(en.settings.media_download_speed_fast_warning_body),
    ).toBeTruthy();
    expect(trigger().textContent).toContain(
      en.settings.media_download_speed_medium,
    );
    expect(getMediaDownloadSpeed()).toBe("medium");
    expect(
      JSON.parse(localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY) ?? "null"),
    ).toEqual({ speed: "medium" });

    fireEvent.click(
      screen.getByRole("button", {
        name: en.settings.media_download_speed_fast_warning_cancel,
      }),
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getMediaDownloadSpeed()).toBe("medium");
    expect(trigger().textContent).toContain(
      en.settings.media_download_speed_medium,
    );
  });

  it("applies fast immediately on confirm and persists it", () => {
    pick(en.settings.media_download_speed_fast);

    fireEvent.click(
      screen.getByRole("button", {
        name: en.settings.media_download_speed_fast_warning_confirm,
      }),
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getMediaDownloadSpeed()).toBe("fast");
    expect(trigger().textContent).toContain(
      en.settings.media_download_speed_fast,
    );
    expect(
      JSON.parse(localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY) ?? "null"),
    ).toEqual({ speed: "fast" });
  });

  it("closes the dialog without applying when the gate turns off", () => {
    pick(en.settings.media_download_speed_fast);
    fastDialog();

    act(() => {
      setHhpandaGateEnabled(false);
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getMediaDownloadSpeed()).toBe("medium");
  });
});
