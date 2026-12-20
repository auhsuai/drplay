import type { SearchSortSpec } from "../hitSort";
import type { SearchQueryResult } from "./types";

export const EMPTY_QUERY_RESULT: SearchQueryResult = {
  hits: [],
  totalMatches: 0,
  truncated: false,
};

// Sentinel id of the synthetic "Root Folders" node (driveConstants). Repeated
// here as a literal because the worker/engine must stay import-light (the
// real constant imports nothing heavy, but the engine is hosted in a Worker
// realm where driveConstants pulls the whole shared-constants module).
export const VIRTUAL_ROOT_ID = "__drplay_virtual_root__";

// The no-spec default. Equal to what the hook sends, so the engine's default
// ordering and an explicit relevance request can never disagree.
export const DEFAULT_RELEVANCE: SearchSortSpec = {
  field: "relevance",
  dir: "desc",
};

// Name matches matter most, then real ID3 title, then artist (plan: exact >
// prefix > fuzzy; name > title > artist).
export const NAME_BOOST = 3;
export const TITLE_BOOST = 2;
export const ARTIST_BOOST = 1.5;
// Fractional fuzziness: max edit distance = 20% of the term length.
export const FUZZY = 0.2;
