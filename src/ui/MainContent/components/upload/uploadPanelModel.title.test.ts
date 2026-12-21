import { describe, expect, it } from "vitest";

import { panelTitleState } from "./uploadPanelModel";
import { job } from "./uploadPanelModel.testUtils";

describe("panelTitleState", () => {
  it("says 'uploading' while any job is unfinished", () => {
    expect(panelTitleState([job({ status: "uploading" })])).toEqual({
      kind: "uploading",
    });
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "queued" }),
      ]),
    ).toEqual({ kind: "uploading" });
  });

  it("counts the clean finish", () => {
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "succeeded" }),
      ]),
    ).toEqual({ kind: "done", done: 2, total: 2, skipped: 0 });
    expect(panelTitleState([])).toEqual({
      kind: "done",
      done: 0,
      total: 0,
      skipped: 0,
    });
  });

  it("carries the failure count when the queue ends with casualties", () => {
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "failed" }),
        job({ status: "failed" }),
      ]),
    ).toEqual({ kind: "partial", done: 1, total: 3, failed: 2, skipped: 0 });
  });

  it("treats skipped rows as finished, never as failures", () => {
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "skipped" }),
      ]),
    ).toEqual({ kind: "done", done: 1, total: 2, skipped: 1 });
    expect(panelTitleState([job({ status: "skipped" })])).toEqual({
      kind: "done",
      done: 0,
      total: 1,
      skipped: 1,
    });
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "failed" }),
        job({ status: "skipped" }),
      ]),
    ).toEqual({
      kind: "partial",
      done: 1,
      total: 3,
      failed: 1,
      skipped: 1,
    });
    expect(
      panelTitleState([
        job({ status: "uploading" }),
        job({ status: "skipped" }),
      ]),
    ).toEqual({ kind: "uploading" });
  });
});
