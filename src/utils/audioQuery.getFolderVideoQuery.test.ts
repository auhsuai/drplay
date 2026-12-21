import { describe, it, expect } from "vitest";
import { getFolderVideoQuery } from "./audioQuery";

describe("getFolderVideoQuery", () => {
  it("scopes each video extension on video/* OR application/octet-stream", () => {
    const q = getFolderVideoQuery("abc123");
    expect(q).toBe(
      "'abc123' in parents and trashed=false and (mimeType='application/vnd.google-apps.folder' or (name contains '.mkv' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.mp4' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.webm' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.m4v' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.mov' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.avi' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.wmv' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.flv' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.mpeg' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.mpg' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.ogv' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.3gp' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.vob' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.asf' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.ts' and (mimeType contains 'video/' or mimeType='application/octet-stream')))",
    );
  });
});