// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFolderInput } from "../../audioEditor/folderResolver";
import {
  FolderResolveError,
  parseFolderInput,
} from "../../audioEditor/folderInput";
import type { ResolvedFolder } from "../../audioEditor/folderResolver";
import en from "../../locales/en/translation.json";
import {
  VALID_FOLDER,
  deferred,
  fetchSpy,
  linkInput,
  onConfirm,
  renderDialog,
  resetSharedFolderDialogMocks,
} from "./SharedFolderDialog.testUtils";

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

beforeEach(() => {
  resetSharedFolderDialogMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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
