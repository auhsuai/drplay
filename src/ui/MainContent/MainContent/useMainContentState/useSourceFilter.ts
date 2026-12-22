import React, { useEffect } from "react";
import { useDriveStore } from "../../../../store/driveStore";
import { resetSourceFilter } from "../../utils/mainContentSelection";
import { rootSource, type RootSource } from "../../../../utils/rootFolders";

/**
 * Display-only source filter for the virtual root (never persisted).
 * Empty array = no filter (all roots); otherwise a non-empty selected set.
 */
export function useSourceFilter(isVirtualRoot: boolean) {
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const availableRootSources = React.useMemo(() => {
    const present = new Set<RootSource>();
    for (const root of rootFolders) present.add(rootSource(root));
    return [...present];
  }, [rootFolders]);

  const [sourceFilter, setSourceFilter] = React.useState<RootSource[]>([]);
  useEffect(() => {
    if (!isVirtualRoot) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- pre-existing display-filter reset, moved unchanged
      setSourceFilter((prev) => resetSourceFilter(prev));
    }
  }, [isVirtualRoot]);
  const effectiveSourceFilter = React.useMemo(
    () =>
      sourceFilter.filter((source) => availableRootSources.includes(source)),
    [sourceFilter, availableRootSources],
  );

  return { availableRootSources, effectiveSourceFilter, setSourceFilter };
}
