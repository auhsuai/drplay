import type { getAppConfig } from "../utils/driveApi";
import type { RootFolder } from "../utils/rootFolders";
import { ROOT_FOLDERS_KEY } from "../utils/storageKeys";

export type AppConfigReadResult = Awaited<ReturnType<typeof getAppConfig>>;

export const foundConfig = (config: Record<string, unknown>): AppConfigReadResult => ({
  status: "found",
  config,
});
export const makeRoots = (ids: string[]): RootFolder[] =>
  ids.map((id) => ({ id, name: `Root ${id}` }));
export const readStoredRoots = (): unknown => {
  const raw = localStorage.getItem(ROOT_FOLDERS_KEY);
  return raw === null ? null : JSON.parse(raw);
};
