import { useSyncExternalStore } from "react";
import {
  isHhpandaGateEnabled,
  subscribeHhpandaGate,
} from "../utils/hhpandaGate";

export function useHhpandaGateEnabled(): boolean {
  return useSyncExternalStore(
    subscribeHhpandaGate,
    isHhpandaGateEnabled,
    () => false,
  );
}
