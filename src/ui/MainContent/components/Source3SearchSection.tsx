import { useEffect, useState } from "react";
import { CircleAlert, Link, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Source3SearchState } from "../../../hooks/useSource3Search";
import { usePinnedIds } from "../../../hooks/usePinnedIds";
import {
  coverRetrySrc,
  FOLDER_COVER_MAX_RETRIES,
} from "../../../utils/coverRetry";
import type { Source3ShowSummary } from "../../../utils/source3Api";
import {
  ensureSource3CoverCached,
  source3CoverUrl,
} from "../../../utils/source3Covers";
import {
  SOURCE3_ROOT_ID,
  source3ShowFolderId,
} from "../../../utils/source3Root";
import { WebShowSearchRow } from "./WebShowSearchRow";

function Source3SearchRow({
  show,
  onSelect,
  isPinned,
}: {
  show: Source3ShowSummary;
  onSelect: (show: Source3ShowSummary) => void;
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
    <WebShowSearchRow
      folderId={source3ShowFolderId(show.slug)}
      title={show.title}
      sourceKind="source3"
      parentId={SOURCE3_ROOT_ID}
      isPinned={isPinned}
      onSelect={() => {
        onSelect(coverPath !== "" ? { ...show, coverPath } : show);
      }}
      testId="source3-search-row"
      dataAttributes={{ "data-source3-slug": show.slug }}
    >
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
          className="w-12 h-12 rounded-lg object-cover bg-gray-200 dark:bg-[#121212]"
        />
      ) : (
        <div
          data-testid="source3-search-placeholder"
          className="w-12 h-12 rounded-lg flex items-center justify-center bg-amber-100 dark:bg-amber-900/30 text-amber-500"
          aria-hidden="true"
        >
          <Link className="w-6 h-6" />
        </div>
      )}
    </WebShowSearchRow>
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
  const pinnedIds = usePinnedIds();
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
            <Source3SearchRow
              key={show.slug}
              show={show}
              onSelect={onSelect}
              isPinned={pinnedIds.has(source3ShowFolderId(show.slug))}
            />
          ))}
        </div>
      )}
    </section>
  );
}
