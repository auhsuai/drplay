// Probe (KHÔNG phải regression test): Drive `name contains` có thực sự khớp
// đúng như production giả định (khoảng trắng/tokenization/case/đuôi mở rộng)?
//
// File này SKIP SẠCH khi thiếu DRPLAY_PROBE_ACCESS_TOKEN — CI và `vitest run`
// bình thường không bao giờ gọi Drive. Chạy tay theo huớng dẫn trong
// docs/drive-query-prefix-smoke-test.md.
//
// Nguyên tắc:
// - Query dùng ĐÚNG builder production (getMediaQuery / getMediaListChains /
//   getFolderMediaQuery) cho case full-sync + folder.
// - Case 1..5 là probe `name contains '<literal>'` để khám phá cách Drive
//   tokenize tên file (đây là giả định nền của mọi clause trong audioQuery).
// - Chỉ assert HTTP 200 (Drive chấp nhận query). KHÔNG assert hành vi prefix:
//   kết quả được IN RA để người chạy quyết định, không làm đỏ test.
// - Không in token/header. Chỉ in status + tên file khớp.
import { describe, expect, it } from "vitest";
import {
  getFolderMediaQuery,
  getMediaListChains,
  getMediaQuery,
} from "./audioQuery";

const ACCESS_TOKEN = process.env.DRPLAY_PROBE_ACCESS_TOKEN ?? "";
const FOLDER_ID = process.env.DRPLAY_PROBE_FOLDER_ID ?? "";

const DRIVE_FILES_ENDPOINT = "https://www.googleapis.com/drive/v3/files";
const PROBE_PAGE_SIZE = "100";
const PROBE_FIELDS = "files(id,name,mimeType)";

interface ProbeFile {
  id?: string;
  name?: string;
  mimeType?: string;
}

interface ProbeResult {
  status: number;
  files: ProbeFile[];
  /** Body thô, chỉ dùng để giải thích khi status != 200. */
  body: string;
}

async function runProbe(query: string): Promise<ProbeResult> {
  const url = new URL(DRIVE_FILES_ENDPOINT);
  url.searchParams.append("q", query);
  url.searchParams.append("pageSize", PROBE_PAGE_SIZE);
  url.searchParams.append("fields", PROBE_FIELDS);

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
  });
  let body = "";
  try {
    body = await res.text();
  } catch {
    // Body chỉ là chẩn đoán: không đọc được thì vẫn báo status.
    body = "";
  }
  let files: ProbeFile[] = [];
  try {
    const parsed = JSON.parse(body) as { files?: ProbeFile[] };
    files = Array.isArray(parsed.files) ? parsed.files : [];
  } catch {
    files = [];
  }
  return { status: res.status, files, body };
}

/** In kết quả của MỘT case: status + tên/mime khớp, kèm kỳ vọng ghi chú. */
function reportCase(
  label: string,
  query: string,
  expectation: string,
  result: ProbeResult,
): void {
  const names = result.files.map((file) => file.name ?? "(no name)");
  console.table([
    {
      case: label,
      status: result.status,
      matches: result.files.length,
      names: names.join(" | "),
      expectation,
    },
  ]);
  console.log(`[probe] ${label} q=${query}`);
}

describe.skipIf(ACCESS_TOKEN === "")(
  "Drive `name contains` prefix probe (manual, needs DRPLAY_PROBE_ACCESS_TOKEN)",
  () => {
    it("prefix/whitespace/case probes accepted by the Drive query parser", async () => {
      const cases: Array<{
        label: string;
        query: string;
        expectation: string;
      }> = [
        {
          label: "1. exact name + audio/mpeg",
          query: "name contains 'bai hat.mp3'",
          expectation:
            "khớp file 'bai hat.mp3' (audio/mpeg); nếu 0 kết quả → Drive tokenize theo khoảng trắng",
        },
        {
          label: "2. exact name + octet-stream",
          query: "name contains 'bai hat.mp3'",
          expectation:
            "cùng tên nhưng file có mimeType application/octet-stream (bản upload của app)",
        },
        {
          label: "3. no space + octet-stream",
          query: "name contains 'baihat.mp3'",
          expectation:
            "1 nếu Drive bỏ khoảng trắng khi tokenize, 0 nếu khớp theo cụm từ nguyên văn",
        },
        {
          label: "4. UPPERCASE name + audio/mpeg",
          query: "name contains 'SONG.MP3'",
          expectation:
            "1 nếu `contains` không phân biệt hoa/thường (giả định của extension clause)",
        },
        {
          label: "5. false-positive 'my.mp3.bak'",
          query: "name contains 'my.mp3.bak'",
          expectation:
            "chỉ báo file có xuất hiện hay không; classifier local (isPlayableMediaFile) phải chặn nó",
        },
      ];

      for (const probe of cases) {
        const result = await runProbe(probe.query);
        reportCase(probe.label, probe.query, probe.expectation, result);
        expect(
          result.status,
          `Drive từ chối query của case "${probe.label}"`,
        ).toBe(200);
      }
    });

    it("production full-sync chains and folder listing queries are accepted", async () => {
      for (const chain of getMediaListChains()) {
        const result = await runProbe(chain.query);
        reportCase(
          `6a. full-sync chain '${chain.id}'`,
          chain.query,
          "status 200 + số file của chain (folders/audio/video)",
          result,
        );
        expect(
          result.status,
          `Drive từ chối query của chain "${chain.id}"`,
        ).toBe(200);
      }

      const library = await runProbe(getMediaQuery());
      reportCase(
        "6b. library query (getMediaQuery)",
        getMediaQuery(),
        "status 200 + số file của toàn thư viện",
        library,
      );
      expect(library.status, "Drive từ chối query getMediaQuery()").toBe(200);

      if (FOLDER_ID === "") {
        // Không có folder id thì bỏ qua các case folder (không fail).
        console.log(
          "[probe] DRPLAY_PROBE_FOLDER_ID trống → bỏ qua getFolderMediaQuery",
        );
        return;
      }

      const folder = await runProbe(getFolderMediaQuery(FOLDER_ID));
      reportCase(
        "6c. folder query (getFolderMediaQuery)",
        getFolderMediaQuery(FOLDER_ID),
        "status 200 + số file trong folder",
        folder,
      );
      expect(folder.status, "Drive từ chối query getFolderMediaQuery()").toBe(
        200,
      );
    });
  },
);
