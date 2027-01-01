import React, { useEffect } from "react";
import { useDriveStore } from "../../../../store/driveStore";
import { resetSourceFilter } from "../../utils/mainContentSelection";
import {
  rootSource,
  rootSourceCategory,
  type RootSourceCategory,
} from "../../../../utils/rootFolders";

/**
 * Display-only source filter for the virtual root (never persisted).
 * Empty array = no filter (all roots); otherwise a non-empty selected set.
 */
export function useSourceFilter(isVirtualRoot: boolean) {
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const { availableCategories, categoryCounts } = React.useMemo(() => {
    const present = new Set<RootSourceCategory>();
    const counts: Record<RootSourceCategory, number> = {
      google: 0,
      telegram: 0,
      link: 0,
      sports: 0,
    };
    for (const root of rootFolders) {
      const category = rootSourceCategory(rootSource(root));
      present.add(category);
      counts[category] += 1;
    }
    return { availableCategories: [...present], categoryCounts: counts };
  }, [rootFolders]);

  const [sourceFilter, setSourceFilter] = React.useState<RootSourceCategory[]>(
    [],
  );
  useEffect(() => {
    if (!isVirtualRoot) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- pre-existing display-filter reset, moved unchanged
      setSourceFilter((prev) => resetSourceFilter(prev));
    }
  }, [isVirtualRoot]);
  const effectiveSourceFilter = React.useMemo(
    () =>
      sourceFilter.filter((category) => availableCategories.includes(category)),
    [sourceFilter, availableCategories],
  );

  return {
    availableCategories,
    categoryCounts,
    effectiveSourceFilter,
    setSourceFilter,
  };
}
