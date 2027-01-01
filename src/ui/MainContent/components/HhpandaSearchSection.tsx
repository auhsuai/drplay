import { useEffect, useState } from "react";
import { Folder } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { HhpandaSearchState } from "../../../hooks/useHhpandaSearch";
import { usePinnedIds } from "../../../hooks/usePinnedIds";
import type { HhpandaShowSummary } from "../../../utils/hhpandaApi";
import {
  coverRetrySrc,
  FOLDER_COVER_MAX_RETRIES,
} from "../../../utils/coverRetry";
import {
  HHPANDA_ROOT_ID,
  hhpandaShowFolderId,
} from "../../../utils/hhpandaRoot";
import {
  buildHhpandaCoverUrl,
  ensureHhpandaCoverCached,
} from "../../../utils/hhpandaCovers";
import { WebShowSearchRow } from "./WebShowSearchRow";
import { SearchErrorBox } from "./SearchErrorBox";
import { WebSourceBadge } from "./WebSourceBadge";

function HhpandaSearchRow({
  show,
  onSelect,
  isPinned,
  showSourceBadge,
}: {
  show: HhpandaShowSummary;
  onSelect: (show: HhpandaShowSummary) => void;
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
    void ensureHhpandaCoverCached(show.slug).then((path) => {
      if (alive && path !== null && path.trim() !== "") setCoverPath(path);
    });
    return () => {
      alive = false;
    };
  }, [hasCover, initialCoverPath, show.slug]);

  const localUrl = coverPath !== "" ? buildHhpandaCoverUrl(coverPath) : null;
  const baseSrc = localUrl;
  const failedAttempts =
    baseSrc !== null && failedCover.url === baseSrc ? failedCover.attempts : 0;
  const src =
    baseSrc !== null && failedAttempts <= FOLDER_COVER_MAX_RETRIES
      ? coverRetrySrc(baseSrc, failedAttempts)
      : null;
  const showCover = src !== null;

  return (
    <WebShowSearchRow
      folderId={hhpandaShowFolderId(show.slug)}
      title={show.title}
      sourceKind="hhpanda"
      parentId={HHPANDA_ROOT_ID}
      isPinned={isPinned}
      onSelect={() => {
        onSelect(coverPath !== "" ? { ...show, coverPath } : show);
      }}
      testId="hhpanda-search-row"
      dataAttributes={{ "data-hhpanda-slug": show.slug }}
      sourceBadge={
        showSourceBadge ? <WebSourceBadge source="hhpanda" /> : undefined
      }
    >
      {showCover ? (
        <img
          data-testid="hhpanda-search-cover"
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => {
            if (baseSrc !== null) {
              setFailedCover({
                url: baseSrc,
                attempts: failedAttempts + 1,
              });
            }
          }}
          className="w-12 h-12 rounded-lg object-cover bg-gray-200 dark:bg-[#121212]"
        />
      ) : (
        <div
          className="w-12 h-12 rounded-lg flex items-center justify-center bg-amber-100 dark:bg-amber-900/30 text-amber-500"
          aria-hidden="true"
        >
          <Folder className="w-6 h-6" fill="currentColor" />
        </div>
      )}
    </WebShowSearchRow>
  );
}

/**
 * Online HHPanda show results above the existing local search list. Rows
 * reuse the OmniboxResultRow card styling so the search surface stays
 * consistent; the section only renders while a search is active and the
 * HHPanda gate is on (the hook reports `idle` otherwise).
 */
export function HhpandaSearchSection({
  state,
  onSelect,
  onRetry,
  showSourceBadge = false,
}: {
  state: HhpandaSearchState;
  onSelect: (show: HhpandaShowSummary) => void;
  onRetry?: (() => void) | undefined;
  showSourceBadge?: boolean | undefined;
}) {
  const { t } = useTranslation();
  const pinnedIds = usePinnedIds();
  // Idle, loading or a settled zero-hit search renders nothing; the single
  // app-wide search indicator owns the loading frame instead of a web box.
  if (
    state.status === "idle" ||
    state.status === "loading" ||
    (state.status === "success" && state.items.length === 0)
  ) {
    return null;
  }

  return (
    <section
      data-testid="hhpanda-search-section"
      aria-label={t("hhpanda.search.heading")}
      className="pb-3"
    >
      {state.status === "error" ? (
        <SearchErrorBox
          testId="hhpanda-search-error"
          message={t("hhpanda.search.error")}
          onRetry={onRetry}
        />
      ) : (
        <div className="flex flex-col gap-2">
          {state.items.map((show) => (
            <HhpandaSearchRow
              key={show.slug}
              show={show}
              onSelect={onSelect}
              isPinned={pinnedIds.has(hhpandaShowFolderId(show.slug))}
              showSourceBadge={showSourceBadge}
            />
          ))}
        </div>
      )}
    </section>
  );
}
