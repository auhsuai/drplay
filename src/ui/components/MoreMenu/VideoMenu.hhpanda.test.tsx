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
  type HhpandaMenuSnapshot,
} from "../../../player/menuModel";
import { snapshot } from "../../../player/menuModel.testUtils";
import {
  ENTRIES,
  flyouts,
  itemLabels,
  renderMenu,
  rootMenu,
  rowByLabel,
  rows,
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

function renderHhpandaMenu(hhpanda: HhpandaMenuSnapshot | null) {
  const entries = buildContextMenuModel("full", snapshot({ hhpanda }));
  return renderMenu({ entries, buttonRect: { x: 0, y: 0 } as DOMRect });
}

function lastFlyout(): HTMLElement {
  const all = flyouts();
  const last = all[all.length - 1];
  if (!last) throw new Error("no submenu rendered");
  return last;
}

describe("VideoMenu — HHPanda Playback source section", () => {
  it("renders Playback source with audio/quality options, checks the current one and dispatches ids", () => {
    const { props } = renderHhpandaMenu({
      sources: [1, 2],
      sv: 2,
      quality: "4k",
      busy: false,
    });
    const root = rootMenu();
    expect(itemLabels(root)).toContain("Playback source");
    expect(itemLabels(root)).not.toContain("Vietsub");

    fireEvent.click(rowByLabel(root, /Playback source/));
    const first = lastFlyout();
    expect(itemLabels(first)).toEqual(["Audio", "Quality"]);

    fireEvent.click(rowByLabel(first, /Audio/));
    const audioFlyout = lastFlyout();
    expect(itemLabels(audioFlyout)).toEqual(["Vietsub", "Thuyết Minh"]);
    const sv2 = rowByLabel(audioFlyout, /Thuyết Minh/);
    expect(sv2.getAttribute("aria-checked")).toBe("true");
    const sv1 = rowByLabel(audioFlyout, /Vietsub/);
    expect(sv1.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(sv2);
    expect(props.onSelect).toHaveBeenCalledWith("menu:hhpanda-sv:2");

    fireEvent.click(rowByLabel(rootMenu(), /Quality/));
    const qualityFlyout = lastFlyout();
    expect(itemLabels(qualityFlyout)).toEqual(["1080p", "4K"]);
    const fourK = rowByLabel(qualityFlyout, /4K/);
    expect(fourK.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(fourK);
    expect(props.onSelect).toHaveBeenCalledWith("menu:hhpanda-quality:4k");
  });

  it("disables the section options while busy", () => {
    renderHhpandaMenu({ sources: [1, 2], sv: 1, quality: "1080", busy: true });
    const root = rootMenu();
    const parent = rowByLabel(root, /Playback source/);
    expect(parent.getAttribute("aria-disabled")).toBe("true");
  });

  it("does not render the section for a Drive track or gate-off snapshot (hhpanda null)", () => {
    renderHhpandaMenu(null);
    expect(itemLabels(rootMenu()).join("|")).not.toContain("Playback source");
    // sanity: the shared menu itself still renders
    expect(rows(rootMenu()).length).toBeGreaterThan(0);
    expect((ENTRIES[0] as { id?: string }).id).toBeDefined();
  });
});
