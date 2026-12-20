// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import i18next from "i18next";
import en from "../../../../locales/en/translation.json";
import viTranslation from "../../../../locales/vi/translation.json";

/**
 * The folder-scope rows are the ONLY entry point to the chapter scan, so the
 * whole surface is driven here: the picker must offer the shipped folder list,
 * the button must call the service with the chosen folder, progress and summary
 * must render, and — the assertion that protects Drive's quota — mounting the
 * section must scan NOTHING.
 */

const { scanMock } = vi.hoisted(() => ({ scanMock: vi.fn() }));
vi.mock("../../../../utils/chapters/folderScan", () => ({
  scanFolderChapters: scanMock,
  FOLDER_SCAN_CONCURRENCY: 4,
  FOLDER_SCAN_MAX_ATTEMPTS: 3,
  FOLDER_SCAN_RETRY_BASE_DELAY_MS: 400,
}));

const { tokenMock } = vi.hoisted(() => ({
  tokenMock: vi.fn(() => Promise.resolve<string | null>("token-1")),
}));
vi.mock("../../../../utils/tokenRefresh", () => ({ getValidToken: tokenMock }));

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
  /**
   * i18next's plural resolution: a key called with `count` resolves to
   * `key_one` / `key_other` (the shipped files carry both). The mock must do the
   * same, or every counted assertion would read a raw key instead of copy.
   */
  const resolveWithPlural = (
    key: string,
    count: number | undefined,
  ): string | undefined => {
    if (count === undefined) return resolveKey(key);
    return (
      resolveKey(count === 1 ? `${key}_one` : `${key}_other`) ?? resolveKey(key)
    );
  };
  const resolve = (
    key: string,
    options?: Record<string, string | number> | string,
  ): string => {
    const count = typeof options === "object" ? options["count"] : undefined;
    const template = resolveWithPlural(
      key,
      typeof count === "number" ? count : undefined,
    );
    const fallback =
      (typeof options === "string" ? options : undefined) ??
      (typeof options === "object" ? options["defaultValue"] : undefined) ??
      key;
    if (template === undefined) return String(fallback);
    if (typeof options !== "object") return template;
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
      const value = options[name];
      return typeof value === "string" || typeof value === "number"
        ? String(value)
        : "";
    });
  };
  return { useTranslation: () => ({ t: resolve }) };
});

vi.mock("../../../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { SkipSegmentsSection } from "./index";
import { __resetSkipSegmentsStoreForTest } from "../../../../store/skipSegmentsStore";
import { useDriveStore } from "../../../../store/driveStore";
import { USER_EMAIL_KEY } from "../../../../utils/storageKeys";
import { ROOT_FOLDER_ID } from "../../../../utils/driveConstants";
import { writeChapterScopeFolder } from "../../../../utils/chapters/folderScanScope";
import type { FolderScanSummary } from "../../../../utils/chapters/folderScan";

const EMAIL = "listener@example.com";
const TOGGLE = "skip-segments-section-toggle";
const SCOPE_SELECT = "chapter-scope-select";
const SCAN_BUTTON = "chapter-scope-scan";
const CANCEL_BUTTON = "chapter-scope-cancel";
const PROGRESS = "chapter-scope-progress";
const SUMMARY = "chapter-scope-summary";

const copy = en.skip_segments.chapter_scan;

const ROOTS = [
  { id: "root-anime", name: "Anime" },
  { id: "root-course", name: "Courses" },
];

function summary(
  overrides: Partial<FolderScanSummary> = {},
): FolderScanSummary {
  return {
    total: 3,
    reused: 2,
    fetched: 1,
    changed: 0,
    removed: 0,
    failed: 0,
    processed: 3,
    removedIds: [],
    cancelled: false,
    listFailed: false,
    outcomes: [],
    ...overrides,
  };
}

function renderOpen(): void {
  render(<SkipSegmentsSection />);
  const toggle = screen.getByTestId(TOGGLE);
  if (toggle.getAttribute("aria-expanded") === "false") {
    fireEvent.click(toggle);
  }
}

/** Open the folder dropdown and pick a folder by its visible name. */
function chooseFolder(name: string): void {
  const select = screen.getByTestId(SCOPE_SELECT);
  const trigger = within(select).getByRole("button");
  fireEvent.click(trigger);
  fireEvent.click(within(select).getByRole("button", { name }));
}

function setDrive(folders: typeof ROOTS, currentId = ROOT_FOLDER_ID): void {
  useDriveStore.setState({
    rootFolders: folders,
    isHydrated: true,
    currentFolderId: currentId,
    currentFolderName: currentId === ROOT_FOLDER_ID ? "My Drive" : currentId,
  });
}

beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en }, vi: { translation: viTranslation } },
    interpolation: { escapeValue: false },
  });
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(USER_EMAIL_KEY, EMAIL);
  __resetSkipSegmentsStoreForTest();
  scanMock.mockReset();
  scanMock.mockResolvedValue(summary());
  tokenMock.mockClear();
  tokenMock.mockResolvedValue("token-1");
  useDriveStore.setState({
    rootFolders: [],
    isHydrated: false,
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: "My Drive",
  });
});

afterEach(() => {
  cleanup();
  useDriveStore.setState({
    rootFolders: [],
    isHydrated: false,
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: "My Drive",
  });
});

describe("SkipSegmentsSection — folder scope", () => {
  it("mounting the section scans NOTHING", async () => {
    setDrive(ROOTS);
    renderOpen();

    // The quota guarantee: opening Settings, expanding the panel, or picking a
    // folder must never cost a Drive request. Only the button may. The wait is
    // what makes this test able to FAIL: a scan kicked off from an effect,
    // microtask or timer would land inside this window.
    await waitFor(() => {
      expect(screen.getByTestId(SCAN_BUTTON)).toBeTruthy();
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });

    expect(scanMock).not.toHaveBeenCalled();
    expect(tokenMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId(PROGRESS)).toBeNull();
    expect(screen.queryByTestId(SUMMARY)).toBeNull();
  });

  it("expanding the section does not scan either", () => {
    setDrive(ROOTS);
    render(<SkipSegmentsSection />);
    const toggle = screen.getByTestId(TOGGLE);
    fireEvent.click(toggle);
    fireEvent.click(toggle);

    expect(scanMock).not.toHaveBeenCalled();
  });

  it("offers the configured roots plus the open folder", () => {
    setDrive(ROOTS, "open-folder");
    renderOpen();

    const select = screen.getByTestId(SCOPE_SELECT);
    fireEvent.click(within(select).getByRole("button"));

    for (const name of ["Anime", "Courses", "open-folder"]) {
      expect(within(select).getByRole("button", { name })).toBeTruthy();
    }
  });

  it("does not offer the Drive root sentinel", () => {
    setDrive(ROOTS, ROOT_FOLDER_ID);
    renderOpen();

    const select = screen.getByTestId(SCOPE_SELECT);
    fireEvent.click(within(select).getByRole("button"));

    // "My Drive" would scan every video in the account from one button.
    expect(
      within(select).queryByRole("button", { name: "My Drive" }),
    ).toBeNull();
  });

  it("says so when there is no folder to scan", () => {
    setDrive([], ROOT_FOLDER_ID);
    renderOpen();

    expect(screen.getByText(copy.no_folders)).toBeTruthy();
    expect(screen.queryByTestId(SCOPE_SELECT)).toBeNull();
    // And the button cannot be pressed, because there is no folder id to scan.
    expect(screen.getByTestId(SCAN_BUTTON)).toBeDisabled();
  });

  it("remembers the chosen folder across mounts", () => {
    setDrive(ROOTS);
    writeChapterScopeFolder(EMAIL, "root-course");

    renderOpen();

    expect(screen.getByTestId(SCOPE_SELECT).textContent).toContain("Courses");
  });

  it("persists a new choice and clears the previous summary", async () => {
    setDrive(ROOTS);
    scanMock.mockResolvedValue(summary());
    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));
    await waitFor(() => {
      expect(screen.getByTestId(SUMMARY)).toBeTruthy();
    });

    chooseFolder("Courses");

    // The old summary described Anime; leaving it up would attribute its counts
    // to the folder now selected.
    expect(screen.queryByTestId(SUMMARY)).toBeNull();
    expect(localStorage.getItem(`drplay_chapter_scope_v1:${EMAIL}`)).toBe(
      "root-course",
    );
  });
});

describe("SkipSegmentsSection — the scan runs only on a press", () => {
  it("calls the service with the selected folder and the account's token", async () => {
    setDrive(ROOTS);
    renderOpen();
    chooseFolder("Anime");

    fireEvent.click(screen.getByTestId(SCAN_BUTTON));

    await waitFor(() => {
      expect(scanMock).toHaveBeenCalledTimes(1);
    });
    expect(scanMock.mock.calls[0]?.[0]).toMatchObject({
      token: "token-1",
      folderId: "root-anime",
      locale: "en",
    });
    // The clock is injected so the service stays deterministic.
    expect(scanMock.mock.calls[0]?.[0]).toMatchObject({
      cachedAt: expect.any(Number) as number,
    });
  });

  it("renders progress while it runs, then the summary", async () => {
    setDrive(ROOTS);
    let publish:
      ((progress: { done: number; total: number }) => void) | undefined;
    let finish: ((value: FolderScanSummary) => void) | undefined;
    scanMock.mockImplementation(
      async (input: {
        onProgress?: (progress: { done: number; total: number }) => void;
      }) =>
        new Promise<FolderScanSummary>((resolve) => {
          publish = input.onProgress;
          finish = resolve;
        }),
    );

    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));

    await waitFor(() => {
      expect(scanMock).toHaveBeenCalledTimes(1);
    });

    // The bar is announced with real numbers, not just painted.
    publish?.({ done: 2, total: 5 });
    await waitFor(() => {
      const bar = screen.getByTestId(PROGRESS);
      expect(bar.getAttribute("aria-valuenow")).toBe("2");
      expect(bar.getAttribute("aria-valuemax")).toBe("5");
    });
    expect(screen.getByText(copy.scanning)).toBeTruthy();

    finish?.(summary({ total: 5, reused: 4, fetched: 1, processed: 5 }));
    await waitFor(() => {
      expect(screen.queryByTestId(PROGRESS)).toBeNull();
    });
    const text = screen.getByTestId(SUMMARY).textContent ?? "";
    expect(text).toContain("4 already scanned");
    expect(text).toContain("1 new");
  });

  it("reports the four counts it was given, including removals", async () => {
    setDrive(ROOTS);
    scanMock.mockResolvedValue(
      summary({
        total: 4,
        reused: 1,
        fetched: 1,
        changed: 1,
        removed: 1,
        processed: 3,
        removedIds: ["gone"],
      }),
    );
    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));

    await waitFor(() => {
      expect(screen.getByTestId(SUMMARY)).toBeTruthy();
    });
    const text = screen.getByTestId(SUMMARY).textContent ?? "";
    for (const fragment of [
      "1 already scanned",
      "1 new",
      "1 changed",
      "1 removed",
    ]) {
      expect(text).toContain(fragment);
    }
  });

  it("reports a cancelled pass as stopped, not as a success", async () => {
    setDrive(ROOTS);
    scanMock.mockResolvedValue(
      summary({ total: 9, reused: 3, processed: 3, cancelled: true }),
    );
    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));

    await waitFor(() => {
      expect(screen.getByTestId(SUMMARY)).toBeTruthy();
    });
    expect(screen.getByTestId(SUMMARY).textContent).toContain(copy.cancelled);
  });

  it("cancels through the abort signal when Stop is pressed", async () => {
    setDrive(ROOTS);
    let seenSignal: AbortSignal | undefined;
    scanMock.mockImplementation(
      async (input: { signal?: AbortSignal }) =>
        new Promise<FolderScanSummary>(() => {
          seenSignal = input.signal;
        }),
    );
    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));

    await waitFor(() => {
      expect(screen.getByTestId(CANCEL_BUTTON)).toBeTruthy();
    });
    expect(seenSignal?.aborted).toBe(false);

    fireEvent.click(screen.getByTestId(CANCEL_BUTTON));

    expect(seenSignal?.aborted).toBe(true);
    // Back to idle: the progress bar is gone and the button is pressable again.
    expect(screen.queryByTestId(PROGRESS)).toBeNull();
    expect(screen.getByTestId(SCAN_BUTTON)).not.toBeDisabled();
  });

  it("aborts a running scan when the panel unmounts", async () => {
    setDrive(ROOTS);
    let seenSignal: AbortSignal | undefined;
    scanMock.mockImplementation(
      async (input: { signal?: AbortSignal }) =>
        new Promise<FolderScanSummary>(() => {
          seenSignal = input.signal;
        }),
    );
    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));
    await waitFor(() => {
      expect(screen.getByTestId(CANCEL_BUTTON)).toBeTruthy();
    });

    cleanup();

    // Leaving Settings must stop the pass, not let it run to completion against
    // Drive's quota with no surface to report to.
    expect(seenSignal?.aborted).toBe(true);
  });

  it("ignores a second press while a scan is running", async () => {
    setDrive(ROOTS);
    scanMock.mockImplementation(
      async () => new Promise<FolderScanSummary>(() => {}),
    );
    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));
    await waitFor(() => {
      expect(scanMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId(SCAN_BUTTON));

    expect(scanMock).toHaveBeenCalledTimes(1);
  });

  it("says why nothing was scanned when the session has no token", async () => {
    setDrive(ROOTS);
    tokenMock.mockResolvedValue(null);
    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));

    await waitFor(() => {
      expect(screen.getByTestId(SUMMARY)).toBeTruthy();
    });
    expect(screen.getByTestId(SUMMARY).textContent).toBe(copy.error_no_token);
    expect(scanMock).not.toHaveBeenCalled();
  });

  it("says the folder could not be listed instead of showing a silent zero", async () => {
    setDrive(ROOTS);
    scanMock.mockResolvedValue(
      summary({ total: 0, reused: 0, fetched: 0, listFailed: true }),
    );
    renderOpen();
    chooseFolder("Anime");
    fireEvent.click(screen.getByTestId(SCAN_BUTTON));

    await waitFor(() => {
      expect(screen.getByTestId(SUMMARY)).toBeTruthy();
    });
    expect(screen.getByTestId(SUMMARY).textContent).toBe(copy.list_failed);
  });
});
