// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchWithAuthMock = vi.fn();

vi.mock("../../utils/apiClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/apiClient")>();
  return {
    ...actual,
    fetchWithAuth: (...args: unknown[]) =>
      fetchWithAuthMock(...args) as Promise<Response>,
  };
});
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import { FOLDER_MIME } from "../../utils/driveApi";
import {
  DEFAULT_DASHBOARD_SETTINGS,
  loadDashboardSettings,
  normalizeDashboardSettings,
  saveDashboardSettings,
  type DashboardSettings,
} from "../../audioEditor/settings";
import { AudioEditorDashboard } from "./AudioEditorDashboard";

const TOKEN = "test-token";
const ID1 = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const ID2 = "2ZyXwVuTsRqPoNmLkJiHgFeDcBa987654";
const OLD_ID = "OldFolderId1234567890abcdef";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function listResponse(id: string, name: string): Response {
  return jsonResponse({
    files: [{ id, name, mimeType: FOLDER_MIME, parents: [] }],
  });
}

function getResponse(
  id: string,
  name: string,
  options: { parents?: string[]; mimeType?: string; trashed?: boolean } = {},
): Response {
  return jsonResponse({
    id,
    name,
    mimeType: options.mimeType ?? FOLDER_MIME,
    parents: options.parents ?? [],
    trashed: options.trashed ?? false,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function Harness({
  initial,
  token = TOKEN,
  onPatch,
}: {
  initial: DashboardSettings;
  token?: string | null;
  onPatch?: (patch: Partial<DashboardSettings>) => void;
}) {
  const [settings, setSettings] = useState(initial);
  const settingsRef = useRef(initial);
  const handleChange = (patch: Partial<DashboardSettings>) => {
    onPatch?.(patch);
    const next = normalizeDashboardSettings({
      ...settingsRef.current,
      ...patch,
    });
    settingsRef.current = next;
    setSettings(next);
    saveDashboardSettings(next);
  };
  return (
    <AudioEditorDashboard
      settings={settings}
      onChange={handleChange}
      token={token}
    />
  );
}

function readSettings(initial: DashboardSettings): DashboardSettings {
  saveDashboardSettings(initial);
  return initial;
}

function emptyInitial(): DashboardSettings {
  return readSettings({
    ...DEFAULT_DASHBOARD_SETTINGS,
    channelMatrix: DEFAULT_DASHBOARD_SETTINGS.channelMatrix.map((row) =>
      row.slice(),
    ),
  });
}

describe("AudioEditorDashboard folder fields", () => {
  beforeEach(() => {
    localStorage.clear();
    fetchWithAuthMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("resolves a path, commits the resolved id and metadata, and keeps compact-in-input behavior with no path line", async () => {
    const names = ["Alpha", "Beta", "Series", "dub", "ok"];
    const ids = ["a-id", "b-id", "series-id", "dub-id", "ok-id"];
    let call = 0;
    fetchWithAuthMock.mockImplementation(() => {
      const index = call++;
      return Promise.resolve(
        listResponse(ids[index] ?? "x", names[index] ?? "x"),
      );
    });

    const onPatch = vi.fn();
    render(<Harness initial={emptyInitial()} onPatch={onPatch} />);
    const input = screen.getByLabelText("Source folder");
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    fireEvent.change(input, {
      target: { value: "Alpha/Beta/Series/dub/ok" },
    });
    fireEvent.blur(input);

    const valid = await screen.findByTestId("dashboard-source-folder-valid");
    expect(valid).toBeInTheDocument();
    expect(valid.parentElement).toBe(input.parentElement);
    expect(valid.getAttribute("class")).toContain("absolute");
    expect(valid.getAttribute("class")).toContain("right-3");
    expect(valid.getAttribute("class")).toContain("top-1/2");
    expect(valid.getAttribute("class")).toContain("-translate-y-1/2");
    expect(valid.getAttribute("class")).toContain("pointer-events-none");
    expect(input.className).toContain("pr-10");
    expect(input.className).toContain("text-ellipsis");
    expect(input.parentElement?.className).toContain("relative");
    expect(input.parentElement?.className).toContain("flex-1");
    expect(input.parentElement?.className).toContain("min-w-0");
    expect(screen.queryByTestId("dashboard-source-folder-error")).toBeNull();
    expect(input).toHaveValue("…/Beta/Series/dub/ok");
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(5);

    const saved = loadDashboardSettings();
    expect(saved.sourceFolderId).toBe("ok-id");
    expect(saved.sourceFolderMeta).toEqual({
      kind: "path",
      raw: "Alpha/Beta/Series/dub/ok",
      path: names,
    });

    fireEvent.focus(input);
    expect(input).toHaveValue("Alpha/Beta/Series/dub/ok");
    expect(input.className).not.toContain("text-ellipsis");
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    fireEvent.blur(input);
    expect(input).toHaveValue("…/Beta/Series/dub/ok");
    expect(input.className).toContain("text-ellipsis");
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(5);
    expect(screen.queryByRole("button", { name: /browse/i })).toBeNull();
  });

  it("shows a red X and error for a missing path while preserving the previous valid id", async () => {
    const initial = readSettings({
      ...emptyInitial(),
      sourceFolderId: OLD_ID,
      sourceFolderMeta: { kind: "id", raw: OLD_ID, path: ["Old"] },
    });
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${OLD_ID}`)) {
        return Promise.resolve(getResponse(OLD_ID, "Old"));
      }
      return Promise.resolve(jsonResponse({ files: [] }));
    });

    render(<Harness initial={initial} />);
    await screen.findByTestId("dashboard-source-folder-valid");

    const input = screen.getByLabelText("Source folder");
    expect(
      screen.getByTestId("dashboard-source-folder-path"),
    ).toHaveTextContent("/Old");
    expect(screen.getByText("Source folder").parentElement?.textContent).toBe(
      "Source folder: /Old",
    );
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Missing/path" } });
    // Old path line is cleared as soon as the input changes.
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(input).toHaveValue("Missing/path");
    fireEvent.blur(input);

    expect(await screen.findByText("Đường dẫn không tồn tại")).toBeVisible();
    const errorIcon = screen.getByTestId("dashboard-source-folder-error-icon");
    expect(errorIcon).toBeInTheDocument();
    expect(errorIcon.parentElement).toBe(input.parentElement);
    expect(errorIcon.getAttribute("class")).toContain("absolute");
    expect(errorIcon.getAttribute("class")).toContain("right-3");
    expect(errorIcon.getAttribute("class")).toContain("top-1/2");
    expect(errorIcon.getAttribute("class")).toContain("-translate-y-1/2");
    expect(errorIcon.getAttribute("class")).toContain("pointer-events-none");
    const errorText = screen.getByTestId("dashboard-source-folder-error");
    expect(input.parentElement?.contains(errorText)).toBe(false);
    expect(input.parentElement?.parentElement?.contains(errorText)).toBe(true);
    expect(input.className).toContain("pr-10");
    expect(screen.queryByTestId("dashboard-source-folder-valid")).toBeNull();
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveValue("Missing/path");
    expect(loadDashboardSettings().sourceFolderId).toBe(OLD_ID);
    expect(loadDashboardSettings().sourceFolderMeta).toEqual({
      kind: "id",
      raw: OLD_ID,
      path: ["Old"],
    });

    // Clearing the field commits an empty id without crashing scan/export.
    fireEvent.change(input, { target: { value: "" } });
    expect(loadDashboardSettings().sourceFolderId).toBe("");
    expect(loadDashboardSettings().sourceFolderMeta).toBeNull();
    expect(
      screen.queryByTestId("dashboard-source-folder-error-icon"),
    ).toBeNull();
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
  });

  it("keeps the raw Drive link in the input and shows the truncated resolved path above it", async () => {
    const longName = "Very long folder name for episode dubs 2026 batch final";
    const link = `https://drive.google.com/drive/folders/${ID1}?usp=sharing`;
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${ID1}`)) {
        return Promise.resolve(
          getResponse(ID1, longName, { parents: ["series-id"] }),
        );
      }
      if (parsed.pathname.endsWith("/files/series-id")) {
        return Promise.resolve(
          getResponse("series-id", "Series", { parents: ["root"] }),
        );
      }
      return Promise.resolve(jsonResponse({ error: {} }, 404));
    });

    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Dub folder");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: link } });
    fireEvent.blur(input);

    const dubValid = await screen.findByTestId("dashboard-dub-folder-valid");
    expect(dubValid.parentElement).toBe(input.parentElement);
    expect(dubValid.getAttribute("class")).toContain("right-3");
    expect(dubValid.getAttribute("class")).toContain("top-1/2");
    expect(dubValid.getAttribute("class")).toContain("-translate-y-1/2");
    expect(dubValid.getAttribute("class")).toContain("pointer-events-none");
    expect(input.className).toContain("pr-10");
    expect(input.className).toContain("text-ellipsis");
    expect(input).toHaveValue(link);
    const pathLine = screen.getByTestId("dashboard-dub-folder-path");
    expect(pathLine.textContent?.startsWith("/Series/")).toBe(true);
    expect(pathLine.textContent?.endsWith("…")).toBe(true);
    expect(pathLine.textContent).not.toContain(longName);
    expect(
      screen
        .getByText("Dub folder")
        .parentElement?.textContent?.startsWith("Dub folder: /Series/"),
    ).toBe(true);

    const saved = loadDashboardSettings();
    expect(saved.dubFolderId).toBe(ID1);
    expect(saved.dubFolderMeta).toEqual({
      kind: "id",
      raw: link,
      path: ["Series", longName],
    });
    fireEvent.focus(input);
    expect(input).toHaveValue(link);
    fireEvent.blur(input);
    expect(input).toHaveValue(link);
  });

  it("shows the slash + ASCII ellipsis prefix on the path line for a deep link folder", async () => {
    const link = `https://drive.google.com/drive/folders/${ID1}`;
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      const name = parsed.pathname;
      if (name.endsWith(`/files/${ID1}`)) {
        return Promise.resolve(getResponse(ID1, "Series", { parents: ["p1"] }));
      }
      if (name.endsWith("/files/p1")) {
        return Promise.resolve(
          getResponse("p1", "One Piece", { parents: ["p2"] }),
        );
      }
      if (name.endsWith("/files/p2")) {
        return Promise.resolve(getResponse("p2", "Anime", { parents: ["p3"] }));
      }
      if (name.endsWith("/files/p3")) {
        return Promise.resolve(getResponse("p3", "2D", { parents: ["p4"] }));
      }
      if (name.endsWith("/files/p4")) {
        return Promise.resolve(
          getResponse("p4", "Drive", { parents: ["root"] }),
        );
      }
      return Promise.resolve(jsonResponse({ error: {} }, 404));
    });

    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Export folder");
    fireEvent.change(input, { target: { value: link } });
    fireEvent.blur(input);

    const exportValid = await screen.findByTestId(
      "dashboard-export-folder-valid",
    );
    expect(exportValid.parentElement).toBe(input.parentElement);
    expect(exportValid.getAttribute("class")).toContain("right-3");
    expect(exportValid.getAttribute("class")).toContain("top-1/2");
    expect(exportValid.getAttribute("class")).toContain("-translate-y-1/2");
    expect(input.className).toContain("pr-10");
    expect(input).toHaveValue(link);
    expect(
      screen.getByTestId("dashboard-export-folder-path"),
    ).toHaveTextContent("/.../2D/Anime/One Piece/Series");
    expect(screen.getByText("Export folder").parentElement?.textContent).toBe(
      "Export folder: /.../2D/Anime/One Piece/Series",
    );
  });

  it("shows a red X and error for a missing folder id", async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ error: {} }, 404));
    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Export folder");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: ID2 } });
    fireEvent.blur(input);

    expect(
      await screen.findByText("Folder ID không tồn tại/không có quyền"),
    ).toBeVisible();
    const errorIcon = screen.getByTestId("dashboard-export-folder-error-icon");
    expect(errorIcon).toBeInTheDocument();
    expect(errorIcon.parentElement).toBe(input.parentElement);
    expect(errorIcon.getAttribute("class")).toContain("right-3");
    expect(errorIcon.getAttribute("class")).toContain("top-1/2");
    expect(errorIcon.getAttribute("class")).toContain("-translate-y-1/2");
    expect(errorIcon.getAttribute("class")).toContain("pointer-events-none");
    const errorText = screen.getByTestId("dashboard-export-folder-error");
    expect(input.parentElement?.contains(errorText)).toBe(false);
    expect(input.parentElement?.parentElement?.contains(errorText)).toBe(true);
    expect(input.className).toContain("pr-10");
    expect(screen.queryByTestId("dashboard-export-folder-path")).toBeNull();
    expect(input).toHaveValue(ID2);
    expect(loadDashboardSettings().exportFolderId).toBe("");
  });

  it("places status icons inside all three folder inputs consistently", async () => {
    const link = `https://drive.google.com/drive/folders/${ID1}`;
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${ID1}`)) {
        return Promise.resolve(getResponse(ID1, "DubFolder"));
      }
      if (parsed.pathname.endsWith(`/files/${ID2}`)) {
        return Promise.resolve(getResponse(ID2, "ExportFolder"));
      }
      const q = parsed.searchParams.get("q") ?? "";
      const name = q.match(/name = '([^']+)'/)?.[1] ?? "Folder";
      return Promise.resolve(listResponse(`${name}-id`, name));
    });

    render(<Harness initial={emptyInitial()} />);
    const source = screen.getByLabelText("Source folder");
    const dub = screen.getByLabelText("Dub folder");
    const exp = screen.getByLabelText("Export folder");
    fireEvent.change(source, { target: { value: "Series/dub/ok" } });
    fireEvent.blur(source);
    fireEvent.change(dub, { target: { value: link } });
    fireEvent.blur(dub);
    fireEvent.change(exp, { target: { value: ID2 } });
    fireEvent.blur(exp);

    await screen.findByTestId("dashboard-source-folder-valid");
    await screen.findByTestId("dashboard-dub-folder-valid");
    await screen.findByTestId("dashboard-export-folder-valid");

    for (const [id, input] of [
      ["dashboard-source-folder", source],
      ["dashboard-dub-folder", dub],
      ["dashboard-export-folder", exp],
    ] as const) {
      const icon = screen.getByTestId(`${id}-valid`);
      expect(icon.parentElement).toBe(input.parentElement);
      expect(icon.getAttribute("class")).toContain("absolute");
      expect(icon.getAttribute("class")).toContain("right-3");
      expect(icon.getAttribute("class")).toContain("top-1/2");
      expect(icon.getAttribute("class")).toContain("-translate-y-1/2");
      expect(icon.getAttribute("class")).toContain("pointer-events-none");
      expect(input.className).toContain("pr-10");
      expect(input.className).toContain("text-ellipsis");
      expect(input.parentElement?.className).toContain("relative");
      expect(input.parentElement?.className).toContain("flex-1");
      expect(input.parentElement?.className).toContain("min-w-0");
    }
  });

  it("ignores stale validation responses when a newer input resolves first", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${ID1}`)) return first.promise;
      if (parsed.pathname.endsWith(`/files/${ID2}`)) return second.promise;
      return Promise.resolve(jsonResponse({ error: {} }, 404));
    });

    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Source folder");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: ID1 } });
    fireEvent.blur(input);
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: ID2 } });
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    fireEvent.blur(input);
    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      second.resolve(getResponse(ID2, "Second"));
      await Promise.resolve();
    });
    await screen.findByTestId("dashboard-source-folder-valid");
    expect(
      screen.getByTestId("dashboard-source-folder-path"),
    ).toHaveTextContent("/Second");
    expect(input).toHaveValue(ID2);

    await act(async () => {
      first.resolve(getResponse(ID1, "First"));
      await Promise.resolve();
    });
    expect(
      screen.getByTestId("dashboard-source-folder-path"),
    ).toHaveTextContent("/Second");
    expect(input).toHaveValue(ID2);
    expect(screen.queryByTestId("dashboard-source-folder-error")).toBeNull();
    expect(loadDashboardSettings().sourceFolderId).toBe(ID2);
  });

  it("debounces typing validation and validates immediately on Enter", async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      const q = parsed.searchParams.get("q") ?? "";
      const match = q.match(/name = '([^']+)'/);
      const name = match?.[1] ?? "Folder";
      return Promise.resolve(listResponse(`${name}-id`, name));
    });

    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Source folder");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Series" } });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    await waitFor(
      () => {
        expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      },
      { timeout: 2000 },
    );
    await screen.findByTestId("dashboard-source-folder-valid");
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(input).toHaveValue("Series");

    fireEvent.change(input, { target: { value: "Other" } });
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(loadDashboardSettings().sourceFolderId).toBe("Other-id");
    });
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(input).toHaveValue("Other");
  });

  it("revalidates a legacy folder id on open and reports a missing one without overwriting config", async () => {
    const initial = readSettings({
      ...emptyInitial(),
      sourceFolderId: ID2,
      sourceFolderMeta: null,
    });
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ error: {} }, 404));

    render(<Harness initial={initial} />);
    expect(
      await screen.findByText("Folder ID không tồn tại/không có quyền"),
    ).toBeVisible();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(loadDashboardSettings().sourceFolderId).toBe(ID2);
    expect(loadDashboardSettings().sourceFolderMeta).toBeNull();
  });

  it("restores saved raw input on open and only shows the path line after revalidation succeeds", async () => {
    const pending = deferred<Response>();
    const link = `https://drive.google.com/drive/folders/${ID1}`;
    const initial = readSettings({
      ...emptyInitial(),
      sourceFolderId: ID1,
      sourceFolderMeta: {
        kind: "id",
        raw: link,
        path: ["A", "B", "C", "D", "E"],
      },
    });
    fetchWithAuthMock.mockReturnValue(pending.promise);

    render(<Harness initial={initial} />);
    const input = screen.getByLabelText("Source folder");
    expect(input).toHaveValue(link);
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(screen.queryByTestId("dashboard-source-folder-valid")).toBeNull();
    expect(
      screen.queryByTestId("dashboard-source-folder-error-icon"),
    ).toBeNull();

    await act(async () => {
      pending.resolve(getResponse(ID1, "E"));
      await Promise.resolve();
    });
    await screen.findByTestId("dashboard-source-folder-valid");
    expect(input).toHaveValue(link);
    expect(
      screen.getByTestId("dashboard-source-folder-path"),
    ).toHaveTextContent("/E");
    expect(screen.getByText("Source folder").parentElement?.textContent).toBe(
      "Source folder: /E",
    );
    expect(loadDashboardSettings().sourceFolderMeta?.path).toEqual(["E"]);
  });

  it("shows the not-logged-in error without deleting the stored id", async () => {
    const initial = readSettings({
      ...emptyInitial(),
      sourceFolderId: OLD_ID,
      sourceFolderMeta: { kind: "id", raw: OLD_ID, path: ["Old"] },
    });
    render(<Harness initial={initial} token={null} />);
    expect(
      await screen.findByText("Chưa đăng nhập Google Drive"),
    ).toBeVisible();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Source folder")).toHaveValue(OLD_ID);
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(loadDashboardSettings().sourceFolderId).toBe(OLD_ID);
  });
});
