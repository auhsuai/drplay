// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { TFunction } from "i18next";
import { sportsMatchFolderId } from "../../../../utils/sportsRoot";

const target = {
  kind: "drive-file" as const,
  id: sportsMatchFolderId("abc123"),
  name: "Home vs Away",
  mimeType: "video/mp4",
  inRoot: true,
  shared: false,
};

vi.mock("../../../../hooks/useOmnibox", () => ({
  useOmnibox: () => ({ target }),
}));

vi.mock("../../../../hooks/useDriveRootSelector", () => ({
  useDriveRootSelector: () => ({
    commitRootFolders: vi.fn(),
  }),
}));

vi.mock("../../../../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

vi.mock("../../../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

import { useOmniboxActions } from "./useOmniboxActions";

describe("useOmniboxActions — Sports locate", () => {
  it("does not dispatch locate-file when the resolved target carries a Sports id", () => {
    const locateSpy = vi.fn();
    window.addEventListener("locate-file", locateSpy);
    const t = ((key: string) => key) as unknown as TFunction;
    try {
      const { result } = renderHook(() =>
        useOmniboxActions({
          query: "sports",
          token: "tok",
          onOpenFolder: vi.fn(),
          t,
          showNewFolderModal: false,
          showBulkMoveScreen: false,
          showBulkDeleteConfirm: false,
          isNowPlayingOpen: false,
        }),
      );

      result.current.handleOmniboxActivate();

      expect(locateSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("locate-file", locateSpy);
    }
  });
});
