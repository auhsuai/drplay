import { useEffect, useState } from "react";
import {
  readListColumnsConfig,
  subscribeListColumnsConfig,
  writeListColumnsConfig,
  type ListColumnsConfig,
} from "../utils/listColumnsConfig";

/**
 * Live read of the persistent column/metadata config. Storage is the single
 * source of truth: same-window writes (custom event) and cross-window writes
 * (storage event) both re-read it into state so the header and every mounted
 * list row update together.
 */
export function useListColumnsConfig(): readonly [
  ListColumnsConfig,
  (config: ListColumnsConfig) => void,
] {
  const [config, setConfig] = useState(readListColumnsConfig);

  useEffect(() => {
    const refresh = (): void => {
      setConfig(readListColumnsConfig());
    };
    refresh();
    return subscribeListColumnsConfig(refresh);
  }, []);

  return [config, writeListColumnsConfig] as const;
}
