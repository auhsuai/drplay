import { useEffect, useState } from "react";
import {
  readDisplayFilterQuery,
  subscribeDisplayFilter,
  writeDisplayFilterQuery,
} from "../utils/displayFilter";

/**
 * Live read of the persistent display filter query. Storage is the single
 * source of truth: same-window writes (custom event) and cross-window writes
 * (storage event) both re-read it into state.
 */
export function useDisplayFilterQuery(): readonly [
  string,
  (query: string) => void,
] {
  const [query, setQuery] = useState(readDisplayFilterQuery);

  useEffect(() => {
    const refresh = (): void => {
      setQuery(readDisplayFilterQuery());
    };
    refresh();
    return subscribeDisplayFilter(refresh);
  }, []);

  return [query, writeDisplayFilterQuery] as const;
}
