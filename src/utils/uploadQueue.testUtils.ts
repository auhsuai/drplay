import { getUploadJobs, type UploadFileInput, type UploadJob } from "./uploadQueue";

export function file(name: string, totalSize = 1024): UploadFileInput {
  return {
    filePath: `C:\\music\\${name}`,
    fileName: name,
    mimeType: "audio/mpeg",
    totalSize,
  };
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export function statuses(): string[] {
  return getUploadJobs().map((job: UploadJob) => job.status);
}

export function uploadingCount(): number {
  return getUploadJobs().filter((job) => job.status === "uploading").length;
}
