import { useEffect, useState } from "react";
import { CircleAlert, Link, LoaderCircle } from "lucide-react";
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

function SieutamphimSearchRow({
  show,
  onSelect,
  isPinned,
}: {
  show: StpShowSummary;
  onSelect: (show: StpShowSummary) => void;
  isPinned: boolean;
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
}: {
  state: StpSearchState;
  onSelect: (show: StpShowSummary) => void;
}) {
  const { t } = useTranslation();
  const pinnedIds = usePinnedIds();
  // Idle or a settled zero-hit search renders nothing; the app's normal
  // empty-search state owns that frame instead of an STP box.
  if (
    state.status === "idle" ||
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
      {state.status === "loading" ? (
        <div
          data-testid="stp-search-loading"
          role="status"
          className="flex items-center gap-2 rounded-xl bg-[#F8F9FA] px-3 py-2.5 text-sm text-gray-500 dark:bg-[#202124] dark:text-gray-400"
        >
          <LoaderCircle className="w-4 h-4 animate-spin shrink-0" aria-hidden />
          {t("stp.search.loading")}
        </div>
      ) : state.status === "error" ? (
        <div
          data-testid="stp-search-error"
          role="status"
          className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm font-medium text-red-600 dark:bg-red-900/20 dark:text-red-400"
        >
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("stp.search.error")}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {state.items.map((show) => (
            <SieutamphimSearchRow
              key={show.slug}
              show={show}
              onSelect={onSelect}
              isPinned={pinnedIds.has(stpShowFolderId(show.slug))}
            />
          ))}
        </div>
      )}
    </section>
  );
}
