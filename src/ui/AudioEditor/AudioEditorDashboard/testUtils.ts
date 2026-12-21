import { FOLDER_MIME } from "../../../utils/driveApi";
import {
  DEFAULT_DASHBOARD_SETTINGS,
  saveDashboardSettings,
  type DashboardSettings,
} from "../../../audioEditor/settings";

export const TOKEN = "test-token";
export const ID1 = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
export const ID2 = "2ZyXwVuTsRqPoNmLkJiHgFeDcBa987654";
export const OLD_ID = "OldFolderId1234567890abcdef";

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function listResponse(id: string, name: string): Response {
  return jsonResponse({
    files: [{ id, name, mimeType: FOLDER_MIME, parents: [] }],
  });
}

export function getResponse(
  id: string,
  name: string,
  options: { parents?: string[]; mimeType?: string; trashed?: boolean } = {},
): Response {
  return jsonResponse({
    id,
    name,
    mimeType: options.mimeType ?? FOLDER_MIME,
    parents: options.parents ?? [],
    trashed: options.trashed ?? false,
  });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}


export function readSettings(initial: DashboardSettings): DashboardSettings {
  saveDashboardSettings(initial);
  return initial;
}

export function emptyInitial(): DashboardSettings {
  return readSettings({
    ...DEFAULT_DASHBOARD_SETTINGS,
    channelMatrix: DEFAULT_DASHBOARD_SETTINGS.channelMatrix.map((row) =>
      row.slice(),
    ),
  });
}
