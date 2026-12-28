import { useSyncExternalStore } from "react";
import {
  isHhpandaGateEnabled,
  subscribeHhpandaGate,
} from "../utils/hhpandaGate";

/** Shared hidden gate value for the SieuTamPhim virtual root. */
export function useSieutamphimGateEnabled(): boolean {
  return useSyncExternalStore(
    subscribeHhpandaGate,
    isHhpandaGateEnabled,
    () => false,
  );
}
