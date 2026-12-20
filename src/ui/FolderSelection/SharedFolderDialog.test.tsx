// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedFolderDialog } from "./SharedFolderDialog";
import { resolveFolderInput } from "../../audioEditor/folderResolver";
import {
  FolderResolveError,
  parseFolderInput,
} from "../../audioEditor/folderInput";
import {
  listSharedWithMeFolders,
  SharedWithMeError,
  type SharedWithMeFolder,
} from "../../utils/sharedWithMe";
import type { ResolvedFolder } from "../../audioEditor/folderResolver";
import en from "../../locales/en/translation.json";
import viLocale from "../../locales/vi/translation.json";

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

vi.mock("../../audioEditor/folderResolver", () => ({
  resolveFolderInput: vi.fn(),
}));

vi.mock("../../utils/sharedWithMe", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../utils/sharedWithMe")>();
  return { ...actual, listSharedWithMeFolders: vi.fn() };
});

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

const onConfirm = vi.fn();
const onCancel = vi.fn();
const fetchSpy = vi.fn();

beforeEach(() => {
  vi.mocked(resolveFolderInput).mockReset();
  vi.mocked(listSharedWithMeFolders).mockReset();
  onConfirm.mockReset();
  onCancel.mockReset();
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderDialog(token = "test-token") {
  return render(
    <SharedFolderDialog
      token={token}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  );
}

function linkInput(): HTMLElement {
  return screen.getByRole("textbox", {
    name: en.shared_folder.link_placeholder,
  });
}

const VALID_FOLDER: ResolvedFolder = {
  kind: "id",
  id: "folder-123",
  name: "Exact Shared Name",
  path: ["Exact Shared Name"],
  resourceKey: "rk-1",
  capabilities: { canDownload: true },
};

describe("SharedFolderDialog link mode", () => {
  it("debounces validation, shows exact folder name + tick inside input, and confirms shared root", async () => {
    vi.mocked(resolveFolderInput).mockResolvedValue(VALID_FOLDER);
    renderDialog();
    const input = linkInput();
    const link =
      "https://drive.google.com/drive/folders/folder-123?resourcekey=rk-1";

    fireEvent.change(input, { target: { value: link } });
    expect(resolveFolderInput).not.toHaveBeenCalled();

    await waitFor(
      () => {
        expect(resolveFolderInput).toHaveBeenCalledTimes(1);
      },
      { timeout: 1500 },
    );
    expect(resolveFolderInput).toHaveBeenCalledWith(
      link,
      "test-token",
      expect.any(AbortSignal),
    );

    await waitFor(() => {
      expect(screen.getByText("Exact Shared Name")).toBeTruthy();
    });
    const tick = screen.getByRole("img", {
      name: en.shared_folder.link_valid,
    });
    expect(input.parentElement?.contains(tick)).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();

    const confirm = screen.getByRole("button", {
      name: en.folder_selection.confirm,
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith({
      id: "folder-123",
      name: "Exact Shared Name",
      source: "shared",
      resourceKey: "rk-1",
      capabilities: { canDownload: true },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("empty input is idle and invalid syntax shows the translated error", async () => {
    vi.mocked(resolveFolderInput).mockImplementation((raw) => {
      const parsed = parseFolderInput(raw);
      if (!parsed.ok) {
        return Promise.reject(
          new FolderResolveError(
            parsed.reason === "invalidLink" ? "idNotFound" : "pathNotFound",
          ),
        );
      }
      return Promise.resolve(VALID_FOLDER);
    });
    renderDialog();
    const input = linkInput();

    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.blur(input);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(resolveFolderInput).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: en.folder_selection.confirm }),
    ).toBeDisabled();

    fireEvent.change(input, {
      target: { value: "https://drive.google.com/not-a-folder" },
    });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(
        en.audio_editor_dashboard.folder_error.id_not_found,
      );
    });
    expect(screen.queryByRole("img")).toBeNull();
    expect(
      screen.getByRole("button", { name: en.folder_selection.confirm }),
    ).toBeDisabled();
  });

  it.each([
    ["idNotFound", "id_not_found"],
    ["notFolder", "not_folder"],
    ["trashed", "trashed"],
    ["permission", "permission"],
    ["network", "network"],
    ["unauthenticated", "unauthenticated"],
  ] as const)("maps %s to its own translated error", async (code, key) => {
    vi.mocked(resolveFolderInput).mockRejectedValue(
      new FolderResolveError(code),
    );
    renderDialog();
    const input = linkInput();
    fireEvent.change(input, {
      target: { value: `https://drive.google.com/drive/folders/${code}` },
    });
    fireEvent.blur(input);

    const expected = en.audio_editor_dashboard.folder_error[key];
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(expected);
    });
    if (code === "permission" || code === "network") {
      expect(screen.getByRole("alert").textContent).not.toBe(
        en.audio_editor_dashboard.folder_error.id_not_found,
      );
    }
    expect(screen.queryByRole("img")).toBeNull();
    expect(
      screen.getByRole("button", { name: en.folder_selection.confirm }),
    ).toBeDisabled();
  });

  it("ignores aborted and stale responses without flashing errors", async () => {
    const first = deferred<ResolvedFolder>();
    const second = deferred<ResolvedFolder>();
    vi.mocked(resolveFolderInput)
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    renderDialog();
    const input = linkInput();

    fireEvent.change(input, { target: { value: "link-one" } });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(resolveFolderInput).toHaveBeenCalledTimes(1);
    });
    const firstSignal = vi.mocked(resolveFolderInput).mock.calls[0]?.[2];
    expect(firstSignal?.aborted).toBe(false);

    fireEvent.change(input, { target: { value: "link-two" } });
    expect(firstSignal?.aborted).toBe(true);
    fireEvent.blur(input);
    await waitFor(() => {
      expect(resolveFolderInput).toHaveBeenCalledTimes(2);
    });
    const secondSignal = vi.mocked(resolveFolderInput).mock.calls[1]?.[2];
    expect(secondSignal?.aborted).toBe(false);

    const folderB: ResolvedFolder = {
      kind: "id",
      id: "folder-b",
      name: "Folder B",
      path: ["Folder B"],
    };
    const folderA: ResolvedFolder = {
      kind: "id",
      id: "folder-a",
      name: "Folder A",
      path: ["Folder A"],
    };
    await act(async () => {
      second.resolve(folderB);
      await second.promise;
    });
    await waitFor(() => {
      expect(screen.getByText("Folder B")).toBeTruthy();
    });

    await act(async () => {
      first.resolve(folderA);
      await first.promise;
    });
    expect(screen.queryByText("Folder A")).toBeNull();
    expect(screen.getByText("Folder B")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores an aborted request error without showing an error or stale result", async () => {
    vi.mocked(resolveFolderInput).mockRejectedValueOnce(
      new DOMException("aborted", "AbortError"),
    );
    renderDialog();
    const input = linkInput();
    fireEvent.change(input, {
      target: { value: "https://drive.google.com/drive/folders/aborted" },
    });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(resolveFolderInput).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    expect(
      screen.getByRole("button", { name: en.folder_selection.confirm }),
    ).toBeDisabled();
  });
});

describe("SharedFolderDialog path mode", () => {
  const PATH_FOLDERS: SharedWithMeFolder[] = [
    {
      id: "s1",
      name: "Shared Alpha",
      resourceKey: "rk-a",
      capabilities: { canDownload: true },
    },
    { id: "s2", name: "Shared Beta" },
    { id: "s3", name: "Family Photos" },
  ];

  function searchInput(): HTMLInputElement {
    return screen.getByRole<HTMLInputElement>("textbox", {
      name: en.search_placeholder,
    });
  }

  async function renderLoadedPath() {
    vi.mocked(listSharedWithMeFolders).mockResolvedValue(PATH_FOLDERS);
    renderDialog();
    fireEvent.click(
      screen.getByRole("button", { name: en.shared_folder.mode_path }),
    );
    await waitFor(() => {
      expect(screen.getByText("Shared Alpha")).toBeTruthy();
    });
  }

  it("loads shared folders via the service with token + abort signal and confirms the selected folder", async () => {
    const pending = deferred<SharedWithMeFolder[]>();
    vi.mocked(listSharedWithMeFolders).mockImplementation(
      () => pending.promise,
    );
    renderDialog();

    fireEvent.click(
      screen.getByRole("button", { name: en.shared_folder.mode_path }),
    );
    expect(screen.getByText(en.shared_folder.path_loading)).toBeTruthy();
    expect(listSharedWithMeFolders).toHaveBeenCalledWith(
      "test-token",
      expect.any(AbortSignal),
    );
    const signal = vi.mocked(listSharedWithMeFolders).mock.calls[0]?.[1];
    expect(signal).toBeInstanceOf(AbortSignal);

    await act(async () => {
      pending.resolve([
        {
          id: "s1",
          name: "Shared A",
          resourceKey: "rk-a",
          capabilities: { canDownload: true },
        },
        { id: "s2", name: "Shared B" },
      ]);
      await pending.promise;
    });
    await waitFor(() => {
      expect(screen.getByText("Shared A")).toBeTruthy();
    });

    const confirm = screen.getByRole("button", {
      name: en.folder_selection.confirm,
    });
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Shared A" }));
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith({
      id: "s1",
      name: "Shared A",
      source: "shared",
      resourceKey: "rk-a",
      capabilities: { canDownload: true },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["unauthenticated", "unauthenticated"],
    ["permission", "permission"],
    ["network", "network"],
  ] as const)(
    "shows a distinct error state for service code %s",
    async (code, key) => {
      vi.mocked(listSharedWithMeFolders).mockRejectedValue(
        new SharedWithMeError(code),
      );
      renderDialog();
      fireEvent.click(
        screen.getByRole("button", { name: en.shared_folder.mode_path }),
      );
      const expected = en.audio_editor_dashboard.folder_error[key];
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toBe(expected);
      });
      expect(screen.getByRole("alert").textContent).not.toBe(
        en.audio_editor_dashboard.folder_error.id_not_found,
      );
      expect(screen.queryByText(en.shared_folder.path_empty)).toBeNull();
    },
  );

  it("shows the short empty state when the service returns no folders", async () => {
    vi.mocked(listSharedWithMeFolders).mockResolvedValue([]);
    renderDialog();
    fireEvent.click(
      screen.getByRole("button", { name: en.shared_folder.mode_path }),
    );
    await waitFor(() => {
      expect(screen.getByText(en.shared_folder.path_empty)).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByRole("button", { name: en.folder_selection.confirm }),
    ).toBeDisabled();
  });

  it("shows a non-empty error state for unknown service failures", async () => {
    vi.mocked(listSharedWithMeFolders).mockRejectedValue(
      new SharedWithMeError("unknown"),
    );
    renderDialog();
    fireEvent.click(
      screen.getByRole("button", { name: en.shared_folder.mode_path }),
    );
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(
        en.folder_selection.folders_error,
      );
    });
    expect(screen.queryByText(en.shared_folder.path_empty)).toBeNull();
  });

  it("aborts the list request on unmount", async () => {
    const pending = deferred<SharedWithMeFolder[]>();
    vi.mocked(listSharedWithMeFolders).mockImplementation(
      () => pending.promise,
    );
    const { unmount } = renderDialog();
    fireEvent.click(
      screen.getByRole("button", { name: en.shared_folder.mode_path }),
    );
    await waitFor(() => {
      expect(listSharedWithMeFolders).toHaveBeenCalledTimes(1);
    });
    const signal = vi.mocked(listSharedWithMeFolders).mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("filters shared folders by name case-insensitively as the user types and clearing restores the full list", async () => {
    await renderLoadedPath();
    const input = searchInput();
    expect(input.getAttribute("aria-label")).toBe(en.search_placeholder);
    expect(input.getAttribute("spellcheck")).toBe("false");

    fireEvent.change(input, { target: { value: "ALPHA" } });
    expect(screen.getByText("Shared Alpha")).toBeTruthy();
    expect(screen.queryByText("Shared Beta")).toBeNull();
    expect(screen.queryByText("Family Photos")).toBeNull();

    fireEvent.change(input, { target: { value: "  family  " } });
    expect(screen.getByText("Family Photos")).toBeTruthy();
    expect(screen.queryByText("Shared Alpha")).toBeNull();
    expect(screen.queryByText("Shared Beta")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: en.common.clear_search }),
    );
    expect(searchInput().value).toBe("");
    expect(screen.getByText("Shared Alpha")).toBeTruthy();
    expect(screen.getByText("Shared Beta")).toBeTruthy();
    expect(screen.getByText("Family Photos")).toBeTruthy();
  });

  it("keeps the current selection and confirm enabled while filtering hides or excludes it", async () => {
    await renderLoadedPath();
    const confirm = screen.getByRole("button", {
      name: en.folder_selection.confirm,
    });
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Shared Alpha" }));
    expect(confirm).toBeEnabled();

    fireEvent.change(searchInput(), { target: { value: "beta" } });
    expect(screen.queryByText("Shared Alpha")).toBeNull();
    expect(screen.getByText("Shared Beta")).toBeTruthy();
    expect(confirm).toBeEnabled();

    fireEvent.change(searchInput(), { target: { value: "zzz" } });
    expect(screen.getByText(en.shared_folder.no_results)).toBeTruthy();
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith({
      id: "s1",
      name: "Shared Alpha",
      source: "shared",
      resourceKey: "rk-a",
      capabilities: { canDownload: true },
    });
  });

  it("allows selecting and confirming a folder while filtered", async () => {
    await renderLoadedPath();
    fireEvent.change(searchInput(), { target: { value: "beta" } });
    expect(screen.queryByText("Shared Alpha")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Shared Beta" }));
    const confirm = screen.getByRole("button", {
      name: en.folder_selection.confirm,
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith({
      id: "s2",
      name: "Shared Beta",
      source: "shared",
    });
  });

  it("shows a short empty-result label when no folders match, distinct from the no-shared-folders state", async () => {
    await renderLoadedPath();
    fireEvent.change(searchInput(), { target: { value: "does-not-exist" } });
    expect(screen.getByText(en.shared_folder.no_results)).toBeTruthy();
    expect(screen.queryByText(en.shared_folder.path_empty)).toBeNull();
    expect(screen.queryByText("Shared Alpha")).toBeNull();
    expect(
      screen.getByRole("button", { name: en.folder_selection.confirm }),
    ).toBeDisabled();

    fireEvent.change(searchInput(), { target: { value: "   " } });
    expect(screen.queryByText(en.shared_folder.no_results)).toBeNull();
    expect(screen.getByText("Shared Alpha")).toBeTruthy();
    expect(screen.getByText("Shared Beta")).toBeTruthy();
    expect(screen.getByText("Family Photos")).toBeTruthy();
  });

  it("does not show the search field while loading or when there are no shared folders", async () => {
    const pending = deferred<SharedWithMeFolder[]>();
    vi.mocked(listSharedWithMeFolders).mockImplementation(
      () => pending.promise,
    );
    renderDialog();
    fireEvent.click(
      screen.getByRole("button", { name: en.shared_folder.mode_path }),
    );
    expect(
      screen.queryByRole("textbox", { name: en.search_placeholder }),
    ).toBeNull();
    await act(async () => {
      pending.resolve([]);
      await pending.promise;
    });
    await waitFor(() => {
      expect(screen.getByText(en.shared_folder.path_empty)).toBeTruthy();
    });
    expect(
      screen.queryByRole("textbox", { name: en.search_placeholder }),
    ).toBeNull();
  });

  it("cancel/X invokes onCancel", () => {
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: en.common.close }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("SharedFolderDialog search locale parity", () => {
  it("declares a short empty-result label in both en and vi, distinct from path_empty", () => {
    expect(en.shared_folder.no_results.trim().length).toBeGreaterThan(0);
    expect(viLocale.shared_folder.no_results.trim().length).toBeGreaterThan(0);
    expect(en.shared_folder.path_empty.trim().length).toBeGreaterThan(0);
    expect(viLocale.shared_folder.path_empty.trim().length).toBeGreaterThan(0);
    expect(viLocale.shared_folder.no_results).not.toBe(
      en.shared_folder.no_results,
    );
    expect(en.shared_folder.no_results).not.toBe(en.shared_folder.path_empty);
    expect(viLocale.shared_folder.no_results).not.toBe(
      viLocale.shared_folder.path_empty,
    );
  });
});
