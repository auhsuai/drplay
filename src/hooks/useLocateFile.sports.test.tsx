// @vitest-environment jsdom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { renderHook } from "@testing-library/react";
import { useLocateFile } from "./useLocateFile";
import { useDriveStore } from "../store/driveStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  SPORTS_ROOT_ID,
  sportsMatchFolderId,
  sportsSourceId,
} from "../utils/sportsRoot";
import { FAKE_TIMERS_TOFAKE, locateAndWait } from "./useLocateFile.testUtils";

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const captureErrorMock = vi.hoisted(() => vi.fn());
const showInfoToastMock = vi.hoisted(() => vi.fn());
const showErrorToastMock = vi.hoisted(() => vi.fn());

vi.mock("../utils/apiClient", () => ({
  fetchWithAuth: fetchWithAuthMock,
}));

vi.mock("../db/db", () => ({
  db: {
    files: { get: vi.fn() },
  },
}));

vi.mock("../utils/errorLog", () => ({
  captureError: captureErrorMock,
}));

vi.mock("../utils/simpleToast", () => ({
  showInfoToast: showInfoToastMock,
  showErrorToast: showErrorToastMock,
}));

vi.mock("react-i18next", () => {
  const t = (key: string, defaultValue?: unknown) =>
    typeof defaultValue === "string" ? defaultValue : key;
  return { useTranslation: () => ({ t }) };
});

let setters: {
  setCurrentFolderId: Mock;
  setCurrentFolderName: Mock;
  setFolderHistory: Mock;
  setActiveTab: Mock;
  setIsLoadingTracks: Mock;
};
let unmountHook: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TOFAKE] });
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
  useDriveStore.setState({
    rootFolders: [{ id: SPORTS_ROOT_ID, name: "Sports", source: "sports" }],
  });
  setters = {
    setCurrentFolderId: vi.fn(),
    setCurrentFolderName: vi.fn(),
    setFolderHistory: vi.fn(),
    setActiveTab: vi.fn(),
    setIsLoadingTracks: vi.fn(),
  };
});

afterEach(() => {
  unmountHook?.();
  unmountHook = undefined;
  useDriveStore.setState({ rootFolders: [] });
  vi.useRealTimers();
});

function mountLocate(currentFolderId: string) {
  const utils = renderHook(() =>
    useLocateFile(
      "tok",
      currentFolderId,
      setters.setCurrentFolderId,
      setters.setCurrentFolderName,
      setters.setFolderHistory,
      setters.setActiveTab,
      setters.setIsLoadingTracks,
    ),
  );
  unmountHook = utils.unmount;
  return utils;
}

describe("useLocateFile — Sports ids are intentionally ignored", () => {
  it("drops Sports match/source/root ids without navigating, toasting or logging", async () => {
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: sportsMatchFolderId("abc123") });
    await locateAndWait({ fileId: sportsSourceId("abc123", "footybite:h") });
    await locateAndWait({ fileId: SPORTS_ROOT_ID });

    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderName).not.toHaveBeenCalled();
    expect(setters.setFolderHistory).not.toHaveBeenCalled();
    expect(setters.setActiveTab).not.toHaveBeenCalled();
    expect(setters.setIsLoadingTracks).not.toHaveBeenCalled();
    expect(utils.result.current.highlightedFileId).toBeNull();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(showInfoToastMock).not.toHaveBeenCalled();
    expect(showErrorToastMock).not.toHaveBeenCalled();
    expect(captureErrorMock).not.toHaveBeenCalled();
  });
});
