// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { TFunction } from "i18next";
import { CopyLinkMenuItem } from "./CopyLinkMenuItem";

vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

afterEach(() => {
  cleanup();
});

const t = ((key: string) => key) as TFunction;

describe("CopyLinkMenuItem sieutamphim guard", () => {
  it("renders nothing for stp synthetic ids or tracks", () => {
    const view = render(
      <CopyLinkMenuItem
        fileId="stp-show:show-a"
        isFolder
        setIsOpen={vi.fn()}
        t={t}
      />,
    );
    expect(view.container.firstChild).toBeNull();
    view.rerender(
      <CopyLinkMenuItem
        fileId="stp:show-a:1"
        track={{
          id: "stp:show-a:1",
          title: "Tập 1",
          artist: "",
          streamUrl: "",
          source: "sieutamphim",
        }}
        setIsOpen={vi.fn()}
        t={t}
      />,
    );
    expect(view.container.firstChild).toBeNull();
  });
});
