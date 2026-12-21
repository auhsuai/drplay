import type { UploadJob } from "../../../../utils/uploadJobTypes";

export function job(over: Partial<UploadJob> = {}): UploadJob {
  return {
    id: "a",
    filePath: "C:\\music\\a.mp3",
    parentId: "FOLDER-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 1000,
    status: "uploading",
    uploaded: 0,
    total: 1000,
    batchId: "batch-1",
    relativePath: "a.mp3",
    ...over,
  };
}
