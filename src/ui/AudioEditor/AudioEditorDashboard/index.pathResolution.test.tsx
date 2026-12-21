// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchWithAuthMock = vi.fn();

vi.mock("../../../utils/apiClient", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/apiClient")>();
  return {
    ...actual,
    fetchWithAuth: (...args: unknown[]) =>
      fetchWithAuthMock(...args) as Promise<Response>,
  };
});
vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import i18n from "../../../i18n";
import { loadDashboardSettings, normalizeDashboardSettings, saveDashboardSettings, type DashboardSettings } from "../../../audioEditor/settings";
import { AudioEditorDashboard } from "./index";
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
import { TOKEN, ID1, OLD_ID, jsonResponse, listResponse, getResponse, readSettings, emptyInitial } from "./testUtils";

describe("AudioEditorDashboard folder fields", () => {
  beforeEach(async () => {
    localStorage.clear();
    fetchWithAuthMock.mockReset();
    await i18n.changeLanguage("en");
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    await i18n.changeLanguage("en");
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

    expect(await screen.findByText("Path not found")).toBeVisible();
    const errorIcon = screen.getByTestId("dashboard-source-folder-error-icon");
    expect(errorIcon).toBeInTheDocument();
    expect(errorIcon.parentElement).toBe(input.parentElement);
    expect(errorIcon.getAttribute("class")).toContain("absolute");
    expect(errorIcon.getAttribute("class")).toContain("right-3");
    expect(errorIcon.getAttribute("class")).toContain("top-1/2");
    expect(errorIcon.getAttribute("class")).toContain("-translate-y-1/2");
    expect(errorIcon.getAttribute("class")).toContain("pointer-events-none");
    const errorText = screen.getByTestId("dashboard-source-folder-error");
    const label = screen.getByText("Source folder");
    expect(errorText.parentElement).toBe(label.parentElement);
    expect(label.parentElement?.contains(input)).toBe(false);
    expect(input.parentElement?.contains(errorText)).toBe(false);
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
});
