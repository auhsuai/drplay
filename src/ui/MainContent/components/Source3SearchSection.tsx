import { useEffect, useState } from "react";
import { CircleAlert, Link, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Source3SearchState } from "../../../hooks/useSource3Search";
import {
  coverRetrySrc,
  FOLDER_COVER_MAX_RETRIES,
} from "../../../utils/coverRetry";
import type { Source3ShowSummary } from "../../../utils/source3Api";
import {
  ensureSource3CoverCached,
  source3CoverUrl,
} from "../../../utils/source3Covers";

function Source3SearchRow({
  show,
  onSelect,
}: {
  show: Source3ShowSummary;
  onSelect: (show: Source3ShowSummary) => void;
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
    void ensureSource3CoverCached(show.slug).then((path) => {
      if (alive && path !== null && path.trim() !== "") setCoverPath(path);
    });
    return () => {
      alive = false;
    };
  }, [hasCover, initialCoverPath, show.slug]);

  const localUrl = coverPath !== "" ? source3CoverUrl(coverPath) : null;
  const failedAttempts =
    localUrl !== null && failedCover.url === localUrl
      ? failedCover.attempts
      : 0;
  const src =
    localUrl !== null && failedAttempts <= FOLDER_COVER_MAX_RETRIES
      ? coverRetrySrc(localUrl, failedAttempts)
      : null;

  return (
    <button
      type="button"
      data-testid="source3-search-row"
      data-source3-slug={show.slug}
      aria-label={show.title}
      title={show.title}
      onClick={() => {
        onSelect(coverPath !== "" ? { ...show, coverPath } : show);
      }}
      className="group w-full cursor-pointer rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/50"
    >
      <div className="relative w-full rounded-xl p-3 transition-all duration-300 flex items-center gap-4 bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] hover:shadow-md active:scale-[0.98] motion-reduce:transition-none">
        {src !== null ? (
          <img
            data-testid="source3-search-cover"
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
            className="w-12 h-12 rounded-lg object-cover shrink-0 bg-gray-200 dark:bg-[#121212]"
          />
        ) : (
          <div
            data-testid="source3-search-placeholder"
            className="relative w-12 h-12 rounded-lg flex items-center justify-center shrink-0 bg-amber-100 dark:bg-amber-900/30 text-amber-500"
            aria-hidden="true"
          >
            <Link className="w-6 h-6" />
          </div>
        )}
        <span className="overflow-hidden flex-1 min-w-0 font-semibold text-[15px] transition-colors truncate leading-tight text-gray-800 dark:text-gray-200 group-hover:text-brand-text">
          {show.title}
        </span>
      </div>
    </button>
  );
}

/** Video source 3 show results above the local search list. */
export function Source3SearchSection({
  state,
  onSelect,
}: {
  state: Source3SearchState;
  onSelect: (show: Source3ShowSummary) => void;
}) {
  const { t } = useTranslation();
  if (
    state.status === "idle" ||
    (state.status === "success" && state.items.length === 0)
  ) {
    return null;
  }

  return (
    <section
      data-testid="source3-search-section"
      aria-label={t("source3.search.heading")}
      className="pb-3"
    >
      <div className="pb-2 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {t("source3.search.heading")}
      </div>
      {state.status === "loading" ? (
        <div
          data-testid="source3-search-loading"
          role="status"
          className="flex items-center gap-2 rounded-xl bg-[#F8F9FA] px-3 py-2.5 text-sm text-gray-500 dark:bg-[#202124] dark:text-gray-400"
        >
          <LoaderCircle className="w-4 h-4 animate-spin shrink-0" aria-hidden />
          {t("source3.search.loading")}
        </div>
      ) : state.status === "error" ? (
        <div
          data-testid="source3-search-error"
          role="status"
          className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm font-medium text-red-600 dark:bg-red-900/20 dark:text-red-400"
        >
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("source3.search.error")}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {state.items.map((show) => (
            <Source3SearchRow key={show.slug} show={show} onSelect={onSelect} />
          ))}
        </div>
      )}
    </section>
  );
}
