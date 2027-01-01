// @vitest-environment jsdom
import "fake-indexeddb/auto";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler, useState } from "react";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import en from "../../locales/en/translation.json";
import { db } from "../../db/db";
import {
  fixtureState,
  installListFolderChildrenMock,
  backButton,
  deferredCallAt,
  renderScreen,
  DIALOG_FOCUSABLE_SELECTOR,
  type NavFrame,
} from "./FolderSelectionScreen.testUtils";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("lucide-react", () => {
  const icons = [
    "Folder",
    "ArrowLeft",
    "HardDrive",
    "Check",
    "Search",
    "LoaderCircle",
    "X",
  ];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

const mocks = vi.hoisted(() => ({
  driveApi: {
    FOLDER_MIME: "application/vnd.google-apps.folder",
    listFolderChildren: vi.fn(),
    searchFolders: vi.fn(),
    getFileParents: vi.fn(),
    getFileName: vi.fn(),
  },
  getValidToken: vi.fn(),
  showErrorToast: vi.fn(),
  captureError: vi.fn(),
}));

vi.mock("../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../utils/drivePagination", () => ({
  listFolderChildren: mocks.driveApi.listFolderChildren,
  searchFolders: mocks.driveApi.searchFolders,
}));
vi.mock("../../utils/apiClient", () => ({
  getValidToken: mocks.getValidToken,
}));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));

// Real Dexie (fake-indexeddb) — root reconciliation is asserted against the
// actual mirror rows instead of a stubbed query chain.
afterEach(async () => {
  await db.files.clear();
});

describe("FolderSelectionScreen Escape close (QP-3 / Esc-close 2026-09-14)", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  // Unmounts the picker on cancel, so close-side effects (focus return) are
  // observable instead of being overwritten by the still-mounted screen.
  function PickerHost({ onCancel }: { onCancel: () => void }) {
    const [open, setOpen] = useState(true);
    if (!open) return null;
    return (
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        onCancel={() => {
          setOpen(false);
          onCancel();
        }}
        initialFolderId="folderB"
        initialFolderHistory={[{ id: "root", name: "My Drive" }]}
      />
    );
  }

  it("Esc trong search có text → clear + blur, picker vẫn mở (staged, parity QSI-1)", async () => {
    const onCancel = vi.fn();
    render(<PickerHost onCancel={onCancel} />);
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    const input = screen.getByPlaceholderText("Search…");
    fireEvent.change(input, { target: { value: "abc" } });
    input.focus();
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: "Escape" });

    expect((input as HTMLInputElement).value).toBe("");
    expect(document.activeElement).not.toBe(input);
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("Search…")).not.toBeNull();
  });

  it("Esc khi search trống → đóng picker (onCancel 1 lần)", async () => {
    const onCancel = vi.fn();
    render(<PickerHost onCancel={onCancel} />);
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByPlaceholderText("Search…")).toBeNull();
  });

  it("Esc đóng picker → focus trả về element đã focus lúc mount (APG focus-return)", async () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const onCancel = vi.fn();
    render(<PickerHost onCancel={onCancel} />);
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

describe("FolderSelectionScreen APG dialog semantics (P2-10-1)", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  it('exposes role="dialog" aria-modal="true" aria-labelledby pointing to the visible title', () => {
    renderScreen();
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe(
      "folder-selection-title",
    );
    const title = document.getElementById("folder-selection-title");
    expect(title).not.toBeNull();
    if (title) expect(dialog.contains(title)).toBe(true);
  });

  it("portals its full-window backdrop to document.body so transformed tab ancestors cannot clip it", () => {
    const onCancel = vi.fn();
    const { container } = render(
      <div
        data-testid="transformed-tab"
        style={{ transform: "translate3d(0, 0, 0)" }}
      >
        <FolderSelectionScreen
          token="test-token"
          onSelectFolder={vi.fn()}
          onCancel={onCancel}
          initialFolderId="folderB"
          initialFolderHistory={[{ id: "root", name: "My Drive" }]}
        />
      </div>,
    );
    const dialog = screen.getByRole("dialog");
    const backdrop = dialog.parentElement as HTMLElement;
    expect(backdrop.parentElement).toBe(document.body);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const tokens = backdrop.className.split(/\s+/);
    expect(tokens).toEqual(expect.arrayContaining(["fixed", "inset-0"]));
    expect(tokens).not.toContain("pointer-events-none");

    fireEvent.click(dialog);
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(backdrop);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("moves focus into the dialog on mount and restores the invoker on unmount", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    // try/finally: a failing assertion must not leak the detached trigger
    // into the shared jsdom body (it would shadow the picker's back button
    // for later tests querying getAllByRole("button")).
    try {
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      const { unmount } = renderScreen();

      expect(document.activeElement).toBe(screen.getByRole("dialog"));

      unmount();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("traps Tab: from the dialog container focus wraps to the first focusable control", () => {
    renderScreen();
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(dialog);

    fireEvent.keyDown(dialog, { key: "Tab" });

    const focusables = dialog.querySelectorAll<HTMLElement>(
      DIALOG_FOCUSABLE_SELECTOR,
    );
    expect(document.activeElement).toBe(focusables[0]);
  });

  it("traps Tab: from the last focusable control focus wraps back to the first", () => {
    renderScreen();
    const dialog = screen.getByRole("dialog");
    const focusables = dialog.querySelectorAll<HTMLElement>(
      DIALOG_FOCUSABLE_SELECTOR,
    );
    const last = focusables[focusables.length - 1];
    if (!last) throw new Error("expected at least one focusable control");
    last.focus();

    fireEvent.keyDown(last, { key: "Tab" });

    expect(document.activeElement).toBe(focusables[0]);
  });

  it("traps Shift+Tab: from the first focusable control focus wraps to the last", () => {
    renderScreen();
    const dialog = screen.getByRole("dialog");
    const focusables = dialog.querySelectorAll<HTMLElement>(
      DIALOG_FOCUSABLE_SELECTOR,
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) throw new Error("expected focusable controls");
    first.focus();

    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });

    expect(document.activeElement).toBe(last);
  });
});

describe("FolderSelectionScreen parent-walk guard (P2-10-4)", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  it("an unusable parent id does not strand the picker in loading (Back + open still work)", async () => {
    mocks.driveApi.getFileParents.mockResolvedValue([undefined]);

    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        initialFolderId="folderB"
        initialFolderHistory={[]}
        appRootFolder="other-root"
      />,
    );
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "f1", name: "Folder 1" }]);
      await Promise.resolve();
    });
    await screen.findByText("Folder 1");

    // Empty history → Back walks to the Drive parent (the patched branch).
    fireEvent.click(backButton());
    await waitFor(() => {
      expect(mocks.driveApi.getFileParents).toHaveBeenCalled();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
    expect(screen.getByText("Folder 1")).not.toBeNull();

    // The picker is not frozen: opening a folder still starts a fetch.
    fireEvent.click(screen.getByRole("button", { name: /Folder 1/ }));
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(2);
    });
  });
});

describe("FolderSelectionScreen navigation loading transition (P2-10-5)", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  // Same Profiler probe as the RC-B flash test above: onRender fires
  // synchronously after every commit, so each entry is one committed frame
  // in order — the entry at the reset index is the FIRST frame the user sees
  // after the click.
  function renderWithFrameProbe() {
    const frames: NavFrame[] = [];
    render(
      <Profiler
        id="nav-loading-probe"
        onRender={() => {
          frames.push({
            skeleton:
              document.querySelector('[data-testid="skeleton-row"]') !== null,
            staleFolderCard: (document.body.textContent ?? "").includes(
              "Folder 1",
            ),
          });
        }}
      >
        <FolderSelectionScreen
          token="test-token"
          onSelectFolder={vi.fn()}
          initialFolderId="folderB"
          initialFolderHistory={[{ id: "root", name: "My Drive" }]}
        />
      </Profiler>,
    );
    return frames;
  }

  async function loadFolderOne() {
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "f1", name: "Folder 1" }]);
      await Promise.resolve();
    });
    await screen.findByText("Folder 1");
  }

  it("breadcrumb click commits the skeleton first, never the previous folder's card (P2-10-5)", async () => {
    const frames = renderWithFrameProbe();
    await loadFolderOne();
    expect(document.querySelector('[data-testid="skeleton-row"]')).toBeNull();

    const before = frames.length;
    fireEvent.click(screen.getByRole("button", { name: "My Drive" }));

    const firstFrame = frames[before];
    expect(firstFrame).toBeDefined();
    // The skeleton is delayed, so the first frame is not a skeleton but must
    // also never show the previous folder's card.
    expect(firstFrame?.skeleton).toBe(false);
    expect(firstFrame?.staleFolderCard).toBe(false);
    expect(await screen.findAllByTestId("skeleton-row")).not.toHaveLength(0);
    expect(frames.slice(before).some((frame) => frame.staleFolderCard)).toBe(
      false,
    );
  });

  it("Back-pop commits the skeleton first, never the previous folder's card (P2-10-5)", async () => {
    const frames = renderWithFrameProbe();
    await loadFolderOne();
    expect(document.querySelector('[data-testid="skeleton-row"]')).toBeNull();

    const before = frames.length;
    fireEvent.click(backButton());

    const firstFrame = frames[before];
    expect(firstFrame).toBeDefined();
    expect(firstFrame?.skeleton).toBe(false);
    expect(firstFrame?.staleFolderCard).toBe(false);
    expect(await screen.findAllByTestId("skeleton-row")).not.toHaveLength(0);
    expect(frames.slice(before).some((frame) => frame.staleFolderCard)).toBe(
      false,
    );
  });
});

describe("FolderSelectionScreen parent-walk token/abort parity (P2-10-6)", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  it("Back parent-walk passes the refreshed token and an abort signal to both Drive calls (parity with fetchFolders/search)", async () => {
    mocks.getValidToken.mockResolvedValue("fresh-token");
    mocks.driveApi.getFileParents.mockResolvedValue(["parentX"]);
    mocks.driveApi.getFileName.mockResolvedValue("Parent X");

    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        initialFolderId="folderB"
        initialFolderHistory={[]}
        appRootFolder="other-root"
      />,
    );
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([]);
      await Promise.resolve();
    });

    fireEvent.click(backButton());
    await waitFor(() => {
      expect(mocks.driveApi.getFileParents).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(mocks.driveApi.getFileName).toHaveBeenCalled();
    });

    expect(mocks.driveApi.getFileParents).toHaveBeenCalledWith(
      "fresh-token",
      "folderB",
      expect.anything(),
    );
    expect(mocks.driveApi.getFileName).toHaveBeenCalledWith(
      "fresh-token",
      "parentX",
      expect.anything(),
    );
  });
});
