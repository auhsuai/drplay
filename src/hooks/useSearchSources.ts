import { useEffect, useState } from "react";
import {
  readSearchSources,
  subscribeSearchSources,
  writeSearchSources,
  type SearchSources,
} from "../utils/searchSources";

/**
 * Live read of the persistent search-source filter. Storage is the single
 * source of truth: same-window writes (custom event) and cross-window writes
 * (storage event) both re-read it into state.
 */
export function useSearchSources(): readonly [
  SearchSources,
  (sources: SearchSources) => void,
] {
  const [sources, setSources] = useState(readSearchSources);

  useEffect(() => {
    const refresh = (): void => {
      setSources(readSearchSources());
    };
    refresh();
    return subscribeSearchSources(refresh);
  }, []);

  return [sources, writeSearchSources] as const;
}
