// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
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
import { TOKEN, ID1, ID2, OLD_ID, jsonResponse, getResponse, deferred, readSettings, emptyInitial } from "./testUtils";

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
  it("revalidates a legacy folder id on open and reports a missing one without overwriting config", async () => {
    const initial = readSettings({
      ...emptyInitial(),
      sourceFolderId: ID2,
      sourceFolderMeta: null,
    });
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ error: {} }, 404));

    render(<Harness initial={initial} />);
    expect(
      await screen.findByText("Folder ID not found or you don't have access"),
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
      await screen.findByText("Not signed in to Google Drive"),
    ).toBeVisible();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Source folder")).toHaveValue(OLD_ID);
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(loadDashboardSettings().sourceFolderId).toBe(OLD_ID);
  });
});
