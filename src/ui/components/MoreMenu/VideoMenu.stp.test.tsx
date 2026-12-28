// @vitest-environment jsdom
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, fireEvent } from "@testing-library/react";
import i18next from "i18next";
import en from "../../../locales/en/translation.json";
import viLocale from "../../../locales/vi/translation.json";
import {
  buildContextMenuModel,
  type StpMenuSnapshot,
} from "../../../player/menuModel";
import { snapshot } from "../../../player/menuModel.testUtils";
import {
  flyouts,
  itemLabels,
  renderMenu,
  rootMenu,
  rowByLabel,
  setupVideoMenuLayout,
  teardownVideoMenuLayout,
} from "./VideoMenu.testUtils";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en }, vi: { translation: viLocale } },
    interpolation: { escapeValue: false },
  });
  setupVideoMenuLayout();
});

afterAll(teardownVideoMenuLayout);

beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: () => {},
  });
});

afterEach(() => {
  cleanup();
});

function renderStpMenu(stp: StpMenuSnapshot | null) {
  const entries = buildContextMenuModel("full", snapshot({ stp }));
  return renderMenu({
    entries,
    buttonRect: { x: 0, y: 0 } as DOMRect,
  });
}

function lastFlyout(): HTMLElement {
  const all = flyouts();
  const last = all[all.length - 1];
  if (!last) throw new Error("no submenu rendered");
  return last;
}

describe("VideoMenu — SieuTamPhim Playback source section", () => {
  it("renders Playback source > Quality with 3 qualities, checks the current one and dispatches ids", () => {
    const { props } = renderStpMenu({ quality: "720", busy: false });
    const root = rootMenu();
    expect(itemLabels(root)).toContain("Playback source");

    fireEvent.click(rowByLabel(root, /Playback source/));
    const sourceFlyout = lastFlyout();
    expect(itemLabels(sourceFlyout)).toEqual(["Quality"]);

    fireEvent.click(rowByLabel(sourceFlyout, /Quality/));
    const qualityFlyout = lastFlyout();
    expect(itemLabels(qualityFlyout)).toEqual(["1080p", "720p", "360p"]);
    expect(rowByLabel(qualityFlyout, /720p/).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      rowByLabel(qualityFlyout, /1080p/).getAttribute("aria-checked"),
    ).toBe("false");
    fireEvent.click(rowByLabel(qualityFlyout, /360p/));
    expect(props.onSelect).toHaveBeenCalledWith("menu:stp-quality:360");
  });

  it("disables the section options while busy", () => {
    renderStpMenu({ quality: "1080", busy: true });
    const parent = rowByLabel(rootMenu(), /Playback source/);
    expect(parent.getAttribute("aria-disabled")).toBe("true");
  });

  it("does not render the section for gate-off / non-STP snapshots (stp null)", () => {
    renderStpMenu(null);
    expect(itemLabels(rootMenu()).join("|")).not.toContain("Playback source");
  });
});
