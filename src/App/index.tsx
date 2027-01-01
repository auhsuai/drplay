import { useCallback } from "react";
import { resolveMyDriveRelanding } from "./appTabNavigation";
import { AppShell } from "./AppShell";
import { clearLocateReturnContext } from "../utils/locateReturn";
import { DisplayFilterProvider } from "../hooks/useDisplayFilteredItems";
import { useAppBootstrap } from "./useAppBootstrap";
import { useAppLifecycle } from "./useAppLifecycle";
import { useAppPlayerSurface } from "./useAppPlayerSurface";
import { useKeyboardNavigationGlobalMode } from "../hooks/useKeyboardNavigationGlobalMode";
import "../App.css";
import type { TabKey } from "../types";

export { loadMinimizeToTrayState } from "../appUiState";

function App() {
  const app = useAppBootstrap();
  const {
    activeTab,
    setActiveTab,
    rootFolders,
    appRootFolder,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
  } = app;
  const player = useAppPlayerSurface(app);
  useKeyboardNavigationGlobalMode();
  useAppLifecycle(app);

  const handleTabChange = useCallback(
    (tab: TabKey) => {
      clearLocateReturnContext();
      const landing = resolveMyDriveRelanding({
        activeTab,
        nextTab: tab,
        rootFolders,
        appRootFolder,
      });
      if (landing) {
        setCurrentFolderId(landing.folderId);
        setCurrentFolderName(landing.folderName);
        setFolderHistory([]);
      }
      setActiveTab(tab);
    },
    [
      activeTab,
      appRootFolder,
      rootFolders,
      setActiveTab,
      setCurrentFolderId,
      setCurrentFolderName,
      setFolderHistory,
    ],
  );

  return (
    <DisplayFilterProvider>
      <AppShell app={app} player={player} onTabChange={handleTabChange} />
    </DisplayFilterProvider>
  );
}

export default App;
