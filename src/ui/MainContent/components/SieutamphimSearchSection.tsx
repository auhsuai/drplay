import { useEffect, useState } from "react";
import { Link } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { StpSearchState } from "../../../hooks/useSieutamphimSearch";
import { usePinnedIds } from "../../../hooks/usePinnedIds";
import {
  coverRetrySrc,
  FOLDER_COVER_MAX_RETRIES,
} from "../../../utils/coverRetry";
import type { StpShowSummary } from "../../../utils/sieutamphimApi";
import {
  ensureStpCoverCached,
  stpCoverUrl,
} from "../../../utils/sieutamphimCovers";
import { STP_ROOT_ID, stpShowFolderId } from "../../../utils/sieutamphimRoot";
import { WebShowSearchRow } from "./WebShowSearchRow";
import { SearchErrorBox } from "./SearchErrorBox";
import { WebSourceBadge } from "./WebSourceBadge";

function SieutamphimSearchRow({
  show,
  onSelect,
  isPinned,
  showSourceBadge,
}: {
  show: StpShowSummary;
  onSelect: (show: StpShowSummary) => void;
  isPinned: boolean;
  showSourceBadge: boolean;
}) {
  const initialCoverPath = show.coverPath?.trim() ?? "";
  const [coverPath, setCoverPath] = useState(initialCoverPath);
  const [failedCover, setFailedCover] = useState<{
    url: string;
    attempts: number;
  }>({ url: "", attempts: 0 });
  const hasCover = show.hasCover === true;

  useEffect(() => {
    if (initialCoverPath !== "") return;
    if (!hasCover) return;
    let alive = true;
    void ensureStpCoverCached(show.slug).then((path) => {
      if (alive && path !== null && path.trim() !== "") setCoverPath(path);
    });
    return () => {
      alive = false;
    };
  }, [hasCover, initialCoverPath, show.slug]);

  // The row shows the Link placeholder until the permanent local cover
  // exists, then switches to the drplay protocol cover URL.
  const localUrl = coverPath !== "" ? stpCoverUrl(coverPath) : null;
  const failedAttempts =
    localUrl !== null && failedCover.url === localUrl
      ? failedCover.attempts
      : 0;
  const src =
    localUrl !== null && failedAttempts <= FOLDER_COVER_MAX_RETRIES
      ? coverRetrySrc(localUrl, failedAttempts)
      : null;

  return (
    <WebShowSearchRow
      folderId={stpShowFolderId(show.slug)}
      title={show.title}
      sourceKind="sieutamphim"
      parentId={STP_ROOT_ID}
      isPinned={isPinned}
      onSelect={() => {
        onSelect(coverPath !== "" ? { ...show, coverPath } : show);
      }}
      testId="stp-search-row"
      dataAttributes={{ "data-stp-slug": show.slug }}
      sourceBadge={
        showSourceBadge ? <WebSourceBadge source="sieutamphim" /> : undefined
      }
    >
      {src !== null ? (
        <img
          data-testid="stp-search-cover"
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => {
            if (localUrl !== null) {
              setFailedCover({
                url: localUrl,
                attempts: failedAttempts + 1,
              });
            }
          }}
          className="w-12 h-12 rounded-lg object-cover bg-gray-200 dark:bg-[#121212]"
        />
      ) : (
        <div
          data-testid="stp-search-placeholder"
          className="w-12 h-12 rounded-lg flex items-center justify-center bg-amber-100 dark:bg-amber-900/30 text-amber-500"
          aria-hidden="true"
        >
          <Link className="w-6 h-6" />
        </div>
      )}
    </WebShowSearchRow>
  );
}

/**
 * SieuTamPhim show results above the existing local search list. Rows reuse
 * the OmniboxResultRow card styling so the search surface stays consistent;
 * the section only renders while a search is active and the shared gate is on
 * (the hook reports `idle` otherwise).
 */
export function SieutamphimSearchSection({
  state,
  onSelect,
  onRetry,
  showSourceBadge = false,
}: {
  state: StpSearchState;
  onSelect: (show: StpShowSummary) => void;
  onRetry?: (() => void) | undefined;
  showSourceBadge?: boolean | undefined;
}) {
  const { t } = useTranslation();
  const pinnedIds = usePinnedIds();
  // Idle, loading or a settled zero-hit search renders nothing; the single
  // app-wide search indicator owns the loading frame instead of an STP box.
  if (
    state.status === "idle" ||
    state.status === "loading" ||
    (state.status === "success" && state.items.length === 0)
  ) {
    return null;
  }

  return (
    <section
      data-testid="stp-search-section"
      aria-label={t("stp.search.heading")}
      className="pb-3"
    >
      {state.status === "error" ? (
        <SearchErrorBox
          testId="stp-search-error"
          message={t("stp.search.error")}
          onRetry={onRetry}
        />
      ) : (
        <div className="flex flex-col gap-2">
          {state.items.map((show) => (
            <SieutamphimSearchRow
              key={show.slug}
              show={show}
              onSelect={onSelect}
              isPinned={pinnedIds.has(stpShowFolderId(show.slug))}
              showSourceBadge={showSourceBadge}
            />
          ))}
        </div>
      )}
    </section>
  );
}
