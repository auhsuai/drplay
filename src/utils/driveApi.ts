// Barrel re-export: Google Drive API resilience layer, split into focused
// modules (driveTypes / driveHttp / driveFiles / driveConfig / driveQuota).
// All consumers import from "./driveApi" — path unchanged.
export {
  DRIVE_MODULE,
  FOLDER_MIME,
  DRIVE_RESOURCE_KEYS_HEADER,
  withDriveResourceKeys,
} from "./driveTypes";
export type { DriveResourceKeyRef } from "./driveTypes";
export type {
  DriveFileItem,
  DriveFilesListResponse,
  DriveFolderItem,
  DriveFoldersListResponse,
  DriveStorageQuota,
  DriveErrorBody,
} from "./driveTypes";
export {
  sleep,
  mergeWithTimeoutSignal,
  classifyDriveError,
  backoffDelay,
  driveFetch,
  readDriveErrorBody,
  isRateLimit403Response,
  isRetryableDriveStatus,
  shouldRetryDriveResponse,
} from "./driveHttp";
export {
  DRIVE_FILES_URL,
  createFolder,
  deleteFile,
  moveFile,
  restoreFile,
  permanentlyDeleteFile,
  getFileParents,
  getFileName,
} from "./driveFiles";
export { getAppConfig, withSaveConfigLock, saveAppConfig } from "./driveConfig";
export type {
  AppConfigFailureReason,
  AppConfigReadResult,
} from "./driveConfig";
export { getDriveStorageQuota } from "./driveQuota";
