// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";

beforeEach(() => {
  localStorage.clear();
});

describe("useHhpandaGateEnabled", () => {
  it("reads the persisted value and re-renders when the gate toggles", () => {
    const { result } = renderHook(() => useHhpandaGateEnabled());
    expect(result.current).toBe(false);

    act(() => {
      setHhpandaGateEnabled(true);
    });
    expect(result.current).toBe(true);

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(result.current).toBe(false);
  });

  it("starts enabled when the persisted setting is already true", () => {
    setHhpandaGateEnabled(true);
    const { result } = renderHook(() => useHhpandaGateEnabled());
    expect(result.current).toBe(true);
  });
});
