import type { TelegramTrackRow } from "../../db/types";
import type {
  RootCapabilities,
  RootFolder,
  RootSource,
} from "../../utils/rootFolders";

export type OmniboxErrorCode =
  | "invalidId"
  | "unsupportedLink"
  | "notFound"
  | "permission"
  | "trashed"
  | "network"
  | "unauthenticated"
  | "telegramUnauthenticated"
  | "telegramNotConfigured"
  | "telegramNotFound"
  | "telegramForbidden";

export interface DriveItemLookup {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  modifiedTime?: string;
  parents: string[];
  trashed: boolean;
  resourceKey?: string;
  capabilities?: RootCapabilities;
}

export interface OmniboxDriveFolderTarget {
  kind: "drive-folder";
  id: string;
  name: string;
  parentId?: string;
  resourceKey?: string;
  capabilities?: RootCapabilities;
  inRoot: boolean;
  shared: boolean;
  rootId?: string;
  rootSource?: RootSource;
  addRoot?: RootFolder;
}

export interface OmniboxDriveFileTarget {
  kind: "drive-file";
  id: string;
  name: string;
  mimeType: string;
  parentId?: string;
  parentName?: string;
  size?: number;
  modifiedTime?: string;
  resourceKey?: string;
  capabilities?: RootCapabilities;
  inRoot: boolean;
  shared: boolean;
  rootId?: string;
  rootSource?: RootSource;
  addRoot?: RootFolder;
}

export interface OmniboxTelegramTarget {
  kind: "telegram-track";
  id: string;
  peerId: string;
  messageId: number;
  topicId?: number;
  title: string;
  originalName: string;
  artist: string;
  durationSecs?: number;
  size?: number;
  modifiedTime?: string;
  telegramUsername?: string;
  rootId: string;
  parentId: string;
  parentName: string;
}

export type OmniboxTarget =
  OmniboxDriveFolderTarget | OmniboxDriveFileTarget | OmniboxTelegramTarget;

export type OmniboxOutcome =
  | { kind: "none" }
  | { kind: "resolved"; target: OmniboxTarget }
  | { kind: "error"; code: OmniboxErrorCode };

export interface OmniboxDriveLookupOptions {
  signal?: AbortSignal | undefined;
  resourceKey?: string | undefined;
}

export interface OmniboxResolverDeps {
  token: string | null;
  rootFolders: readonly RootFolder[];
  accountId: string;
  googleConnected: boolean;
  telegramConnected: boolean;
  fetchDriveItem: (
    id: string,
    options: OmniboxDriveLookupOptions,
  ) => Promise<DriveItemLookup>;
  readDriveParentId: (
    id: string,
    options: OmniboxDriveLookupOptions,
  ) => Promise<string | null>;
  getTelegramTrack: (
    accountId: string,
    peerId: string,
    messageId: number,
  ) => Promise<TelegramTrackRow | undefined>;
  getTelegramTopic: (
    accountId: string,
    peerId: string,
    topicId: number,
  ) => Promise<{ title?: string | null } | undefined>;
}
