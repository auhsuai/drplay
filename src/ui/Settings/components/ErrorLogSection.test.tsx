// @vitest-environment jsdom
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  act,
  within,
} from "@testing-library/react";
import { initReactI18next, useTranslation } from "react-i18next";
import i18n from "i18next";
import { ErrorLogSection } from "./ErrorLogSection";

void i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  resources: {
    en: {
      translation: {
        settings: {
          error_log_title: "Error log",
          error_log_desc: "Recent errors from this app.",
          error_log_copy: "Copy report",
          error_log_copy_selected: "Copy selected text",
          error_log_copied: "Copied",
          error_log_clear: "Clear Log",
          error_log_empty: "No errors have been recorded yet.",
          error_log_note: "filtered",
          error_log_stack: "Stack trace",
          error_log_copy_error: "Could not copy to clipboard.",
          error_log_clear_error: "Failed to clear logs.",
          confirm_clear_logs: "Clear all error logs? This can't be undone.",
          error_log_by_date: "Errors by day",
          error_log_back: "Back",
          error_log_count: "{{count}} errors",
        },
        loading: "Loading…",
        common: {
          cancel: "Cancel",
          delete: "Delete",
          close: "Close",
        },
      },
    },
  },
});

void useTranslation;
import {
  clearErrorLogs,
  exportErrorLogsSanitized,
  exportErrorLogsSanitizedForDate,
  type ErrorLogEntry,
} from "../../../utils/errorLog";

vi.mock("../../../utils/errorLog", async () => {
  const actual = await vi.importActual<
    typeof import("../../../utils/errorLog")
  >("../../../utils/errorLog");
  return {
    ...actual,
    clearErrorLogs: vi.fn(),
    exportErrorLogsSanitized: vi.fn(),
    exportErrorLogsSanitizedForDate: vi.fn(),
  };
});

vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

const clipboardWriteTextMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: clipboardWriteTextMock,
}));

// ErrorLogSection reads logs via useLiveQuery(db.errorLogs). Mock the hook
// with a controllable return value so a test can simulate a Dexie table
// change (new entry added / table cleared) by flipping the mock + rerendering.
const { useLiveQueryMock } = vi.hoisted(() => ({ useLiveQueryMock: vi.fn() }));
vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: useLiveQueryMock,
}));

vi.mock("../../../db/db", () => ({
  db: { errorLogs: { orderBy: vi.fn() } },
}));

const clearErrorLogsMock = vi.mocked(clearErrorLogs);
const exportErrorLogsSanitizedMock = vi.mocked(exportErrorLogsSanitized);
const exportErrorLogsSanitizedForDateMock = vi.mocked(
  exportErrorLogsSanitizedForDate,
);

// Two distinct local dates so grouping has 2 buckets.
const DAY_A = new Date(2023, 10, 1, 9, 0, 0).getTime(); // Nov 1
const DAY_B = new Date(2023, 10, 5, 9, 0, 0).getTime(); // Nov 5
const KEY_A = new Date(DAY_A).toLocaleDateString();
const KEY_B = new Date(DAY_B).toLocaleDateString();

function makeEntries(): ErrorLogEntry[] {
  return [
    {
      id: "a1",
      ts: DAY_A,
      level: "error",
      source: "Player",
      message: "boom day A",
      stack: "at foo (a.ts:1)",
      kind: "playback",
    },
    {
      id: "b1",
      ts: DAY_B,
      level: "warn",
      source: "Drive",
      message: "slow network day B",
    },
  ];
}

// Destructive Clear asks through the in-app ConfirmDialog, not window.confirm
// (the Tauri dialog plugin shadows window.confirm with an async shim invoking a
// command the Rust plugin no longer registers, so it can never resolve). The
// spy below stays installed and must never be called: that is the regression
// guard against reintroducing the native call.
let confirmSpy: MockInstance<(message?: string) => boolean>;

beforeEach(() => {
  vi.clearAllMocks();
  useLiveQueryMock.mockReturnValue([]);
  confirmSpy = vi.spyOn(window, "confirm");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

afterEach(() => {
  cleanup();
  confirmSpy.mockRestore();
});

function clearDialog(): HTMLElement {
  return screen.getByRole("dialog", { name: "Clear Log" });
}

function confirmClear() {
  fireEvent.click(
    within(clearDialog()).getByRole("button", { name: "Delete" }),
  );
}

function cancelClear() {
  fireEvent.click(
    within(clearDialog()).getByRole("button", { name: "Cancel" }),
  );
}

describe("ErrorLogSection", () => {
  it("renders empty state when the live query resolves to []", async () => {
    render(<ErrorLogSection />);
    expect(
      await screen.findByText(/No errors have been recorded yet/i),
    ).toBeTruthy();
    expect(screen.queryByText("boom")).toBeNull();
  });

  it("explains itself in one line under its heading", () => {
    render(<ErrorLogSection />);

    const heading = screen.getByRole("heading", { name: "Error log" });
    const description = screen.getByText("Recent errors from this app.");

    // Same shape every group heading uses: label, then its one-line purpose.
    expect(
      heading.compareDocumentPosition(description) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(heading.parentElement?.className).toContain("gap-1");
  });

  it("gives each day row an error-coloured count badge and a collapsed chevron", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    render(<ErrorLogSection />);
    await screen.findByText(KEY_A);

    const badges = screen.getAllByTestId("error-day-count-badge");
    expect(badges).toHaveLength(2);
    for (const badge of badges) {
      // A day row only exists because errors happened, so the count wears the
      // level tokens instead of the neutral grey pill.
      expect(badge.className).toContain("bg-red-500/15");
      expect(badge.className).toContain("text-red-500");
      expect(badge.className).not.toContain("bg-gray-200");
    }

    const dayA = screen.getByText(KEY_A).closest("button");
    if (dayA === null) throw new Error("expected the day row to be a button");
    // The row is a disclosure: collapsed here, and the arrow is decoration on
    // top of the accessible name (the date).
    expect(dayA.getAttribute("aria-expanded")).toBe("false");
    const chevron = dayA.querySelector("svg");
    expect(chevron).not.toBeNull();
    expect(chevron?.getAttribute("aria-hidden")).toBe("true");
  });

  it("renders each day row card without a border or outline", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    render(<ErrorLogSection />);
    await screen.findByText(KEY_A);

    for (const key of [KEY_A, KEY_B]) {
      const row = screen.getByText(key).closest("button");
      if (row === null) throw new Error("expected the day row to be a button");
      const classes = row.className.split(/\s+/);
      expect(classes).not.toContain("border");
      expect(classes).not.toContain("outline");
      expect(classes).not.toContain("ring");
      expect(row.className).not.toContain("border-gray-200");
      expect(row.className).not.toContain("dark:border-");
    }
  });

  it("renders date groups when the live query resolves to 2 entries on 2 days", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    render(<ErrorLogSection />);
    // Default view = grouped by day; shows date keys, not raw messages.
    expect(await screen.findByText(KEY_B)).toBeTruthy();
    expect(screen.getByText(KEY_A)).toBeTruthy();
    expect(screen.queryByText("boom day A")).toBeNull();
    // Each day row shows a count badge.
    expect(screen.getAllByText("1 errors").length).toBe(2);
  });

  it("clicking a day shows that day's entries and nothing else", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    render(<ErrorLogSection />);
    await screen.findByText(KEY_A);
    fireEvent.click(screen.getByText(KEY_A));

    // detail view: shows day A entry, hides day B entry, shows Back.
    expect(await screen.findByText("boom day A")).toBeTruthy();
    expect(screen.queryByText("slow network day B")).toBeNull();
    expect(screen.getByRole("button", { name: /Back/i })).toBeTruthy();
  });

  it("back button returns to the date-group view", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    render(<ErrorLogSection />);
    await screen.findByText(KEY_A);
    fireEvent.click(screen.getByText(KEY_A));
    await screen.findByText("boom day A");

    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    expect(await screen.findByText(KEY_B)).toBeTruthy();
    expect(screen.queryByText("boom day A")).toBeNull();
  });

  it("copy in day view calls exportErrorLogsSanitizedForDate, not the all-logs export", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    exportErrorLogsSanitizedForDateMock.mockResolvedValue("day report text");
    render(<ErrorLogSection />);
    await screen.findByText(KEY_A);
    fireEvent.click(screen.getByText(KEY_A));
    await screen.findByText("boom day A");

    fireEvent.click(screen.getByRole("button", { name: /Copy report/i }));
    expect(exportErrorLogsSanitizedForDateMock).toHaveBeenCalledTimes(1);
    expect(exportErrorLogsSanitizedForDateMock).toHaveBeenCalledWith(KEY_A);
    expect(exportErrorLogsSanitizedMock).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(clipboardWriteTextMock).toHaveBeenCalledWith("day report text");
  });

  it("copy button calls clipboard.writeText with sanitized text", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    exportErrorLogsSanitizedForDateMock.mockResolvedValue(
      "2023-11-14T22:13:20.000Z [error] Player: boom",
    );
    render(<ErrorLogSection />);
    await screen.findByText(KEY_A);
    fireEvent.click(screen.getByText(KEY_A));
    await screen.findByText((c) => c.startsWith("boom"));
    fireEvent.click(screen.getByRole("button", { name: /Copy report/i }));
    expect(exportErrorLogsSanitizedForDateMock).toHaveBeenCalledTimes(1);
    await screen.findByText(/Copied/);
    await new Promise((r) => setTimeout(r, 0));
    expect(clipboardWriteTextMock).toHaveBeenCalledWith(
      "2023-11-14T22:13:20.000Z [error] Player: boom",
    );
    expect(await screen.findByText(/Copied/)).toBeTruthy();
  });

  it("copy button is disabled when log is empty and in day view", async () => {
    render(<ErrorLogSection />);
    await screen.findByText(/No errors have been recorded yet/i);
    // Copy/Clear buttons are only rendered in day view (selectedDate != null).
    // With empty log there are no day groups to click into, so buttons don't exist.
    expect(screen.queryByRole("button", { name: /Copy report/i })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Copy selected text/i }),
    ).toBeNull();
  });

  it("clear button calls clearErrorLogs and empties the list", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    clearErrorLogsMock.mockResolvedValue(undefined);
    const { rerender } = render(<ErrorLogSection />);
    await screen.findByText(KEY_A);
    fireEvent.click(screen.getByText(KEY_A));
    await screen.findByText((c) => c.startsWith("boom"));
    fireEvent.click(screen.getByRole("button", { name: /Clear/i }));
    expect(
      within(clearDialog()).getByText(
        "Clear all error logs? This can't be undone.",
      ),
    ).toBeTruthy();
    expect(clearErrorLogsMock).not.toHaveBeenCalled();
    await act(async () => {
      confirmClear();
      await Promise.resolve();
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(clearErrorLogsMock).toHaveBeenCalledTimes(1);
    // After clearErrorLogs() the Dexie table changed; the live query re-runs
    // with [] — simulate that subscription push like the real hook would.
    useLiveQueryMock.mockReturnValue([]);
    act(() => {
      rerender(<ErrorLogSection />);
    });
    expect(
      await screen.findByText(/No errors have been recorded yet/i),
    ).toBeTruthy();
  });

  it("clear button keeps the logs when the confirmation is cancelled", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    render(<ErrorLogSection />);
    await screen.findByText(KEY_A);
    fireEvent.click(screen.getByText(KEY_A));
    await screen.findByText("boom day A");

    fireEvent.click(screen.getByRole("button", { name: /Clear/i }));
    cancelClear();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Clear Log" })).toBeNull();
    expect(clearErrorLogsMock).not.toHaveBeenCalled();
    // The day-detail view (and its entries) is untouched.
    expect(screen.getByText("boom day A")).toBeTruthy();
  });

  it("renders a newly captured log without remounting (live table update)", async () => {
    useLiveQueryMock.mockReturnValue([]);
    const { rerender } = render(<ErrorLogSection />);
    expect(
      await screen.findByText(/No errors have been recorded yet/i),
    ).toBeTruthy();

    // REGRESSION (BUG 1): captureError() wrote a new entry into db.errorLogs.
    // The component must show it WITHOUT being remounted — the live query
    // re-runs and pushes the new result.
    useLiveQueryMock.mockReturnValue(makeEntries());
    act(() => {
      rerender(<ErrorLogSection />);
    });

    expect(await screen.findByText(KEY_A)).toBeTruthy();
    expect(screen.queryByText(/No errors have been recorded yet/i)).toBeNull();
  });

  it("live table update is reflected while a day-detail view is open", async () => {
    useLiveQueryMock.mockReturnValue(makeEntries());
    const { rerender } = render(<ErrorLogSection />);
    await screen.findByText(KEY_A);
    fireEvent.click(screen.getByText(KEY_A));
    await screen.findByText("boom day A");

    // New entry lands on the SAME day while its detail view is open.
    const withNewEntry: ErrorLogEntry[] = [
      ...makeEntries(),
      {
        id: "a2",
        ts: DAY_A + 60_000,
        level: "error",
        source: "Player",
        message: "fresh crash on day A",
      },
    ];
    useLiveQueryMock.mockReturnValue(withNewEntry);
    act(() => {
      rerender(<ErrorLogSection />);
    });

    expect(await screen.findByText("fresh crash on day A")).toBeTruthy();
    expect(screen.getByText("boom day A")).toBeTruthy();
  });

  it("sanitizes stale entries (old source URLs/names) when rendering", async () => {
    useLiveQueryMock.mockReturnValue([
      {
        id: "legacy-raw",
        ts: DAY_A,
        level: "error",
        source: "hhpanda",
        message: "GET https://www.hhpanda.st/wp-json?token=abc failed",
        stack: "at f (https://site.api.espn.com/x)",
      },
    ]);
    render(<ErrorLogSection />);
    await screen.findByText(KEY_A);
    fireEvent.click(screen.getByText(KEY_A));
    await screen.findAllByText(/video-source-1/);

    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/hhpanda|espn|token=abc|https?:\/\//i);
    expect(text).toContain("video-source-1");
  });
});
