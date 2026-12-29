import { useEffect, useState } from "react";
import { CircleAlert, Folder, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { HhpandaSearchState } from "../../../hooks/useHhpandaSearch";
import type { HhpandaShowSummary } from "../../../utils/hhpandaApi";
import { coverRetrySrc, FOLDER_COVER_MAX_RETRIES } from "../../../utils/coverRetry";
import {
  buildHhpandaCoverUrl,
  ensureHhpandaCoverCached,
} from "../../../utils/hhpandaCovers";

function HhpandaSearchRow({
  show,
  onSelect,
}: {
  show: HhpandaShowSummary;
  onSelect: (show: HhpandaShowSummary) => void;
}) {
  const initialCoverPath = show.coverPath?.trim() ?? "";
  const [coverPath, setCoverPath] = useState(initialCoverPath);
  const [failedCover, setFailedCover] = useState<{
    url: string;
    attempts: number;
  }>({ url: "", attempts: 0 });
  const thumbnail = show.thumbnail?.trim() ?? "";

  useEffect(() => {
    if (initialCoverPath !== "") return;
    if (thumbnail === "") return;
    let alive = true;
    void ensureHhpandaCoverCached(show.slug, thumbnail).then((path) => {
      if (alive && path !== null && path.trim() !== "") setCoverPath(path);
    });
    return () => {
      alive = false;
    };
  }, [initialCoverPath, show.slug, thumbnail]);

  const localUrl = coverPath !== "" ? buildHhpandaCoverUrl(coverPath) : null;
  const baseSrc = localUrl ?? (thumbnail !== "" ? thumbnail : null);
  const failedAttempts =
    baseSrc !== null && failedCover.url === baseSrc ? failedCover.attempts : 0;
  const src =
    baseSrc !== null && failedAttempts <= FOLDER_COVER_MAX_RETRIES
      ? coverRetrySrc(baseSrc, failedAttempts)
      : null;
  const showCover = src !== null;

  return (
    <button
      type="button"
      data-testid="hhpanda-search-row"
      data-hhpanda-slug={show.slug}
      aria-label={show.title}
      title={show.title}
      onClick={() => {
        onSelect(coverPath !== "" ? { ...show, coverPath } : show);
      }}
      className="group w-full cursor-pointer rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/50"
    >
      <div className="relative w-full rounded-xl p-3 transition-all duration-300 flex items-center gap-4 bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] hover:shadow-md active:scale-[0.98] motion-reduce:transition-none">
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
            className="w-12 h-12 rounded-lg object-cover shrink-0 bg-gray-200 dark:bg-[#121212]"
          />
        ) : (
          <div
            className="relative w-12 h-12 rounded-lg flex items-center justify-center shrink-0 bg-amber-100 dark:bg-amber-900/30 text-amber-500"
            aria-hidden="true"
          >
            <Folder className="w-6 h-6" fill="currentColor" />
          </div>
        )}
        <span className="overflow-hidden flex-1 min-w-0 font-semibold text-[15px] transition-colors truncate leading-tight text-gray-800 dark:text-gray-200 group-hover:text-brand-text">
          {show.title}
        </span>
      </div>
    </button>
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
}: {
  state: HhpandaSearchState;
  onSelect: (show: HhpandaShowSummary) => void;
}) {
  const { t } = useTranslation();
  // Idle or a settled zero-hit search renders nothing; the app's normal
  // empty-search state owns that frame instead of a HHPanda box.
  if (
    state.status === "idle" ||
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
      <div className="pb-2 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {t("hhpanda.search.heading")}
      </div>
      {state.status === "loading" ? (
        <div
          data-testid="hhpanda-search-loading"
          role="status"
          className="flex items-center gap-2 rounded-xl bg-[#F8F9FA] px-3 py-2.5 text-sm text-gray-500 dark:bg-[#202124] dark:text-gray-400"
        >
          <LoaderCircle className="w-4 h-4 animate-spin shrink-0" aria-hidden />
          {t("hhpanda.search.loading")}
        </div>
      ) : state.status === "error" ? (
        <div
          data-testid="hhpanda-search-error"
          role="status"
          className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm font-medium text-red-600 dark:bg-red-900/20 dark:text-red-400"
        >
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("hhpanda.search.error")}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {state.items.map((show) => (
            <HhpandaSearchRow key={show.slug} show={show} onSelect={onSelect} />
          ))}
        </div>
      )}
    </section>
  );
}
