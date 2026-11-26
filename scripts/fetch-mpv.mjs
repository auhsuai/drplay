// Downloads the NEWEST mpv Windows build (x86_64) from zhongfly/mpv-winbuild
// into src-tauri/bin/.
//
// MODES (production is libmpv-only):
//   node scripts/fetch-mpv.mjs                  libmpv only  <- default (production/CI)
//   node scripts/fetch-mpv.mjs --libmpv-only    explicit alias of the default
//   node scripts/fetch-mpv.mjs --with-sidecar   libmpv + mpv.exe sidecar (dev/integration)
//   node scripts/fetch-mpv.mjs --sidecar        same as --with-sidecar
//   append --force to refresh the artifacts selected by the mode to the newest
//   upstream build
//
// Production bundles only libmpv-2.dll (`bundle.resources` in tauri.conf.json).
// The MSI no longer ships mpv.exe because `bundle.externalBin` is empty; users
// install the external mpv player on demand from Settings. The sidecar exe is
// therefore a DEVELOPMENT/integration artifact only: it is never shipped, and
// the default (production) path never resolves, downloads, verifies or touches
// it. Idempotence is per-mode: libmpv mode is satisfied by a valid libmpv-2.dll
// alone, regardless of whether the sidecar exists.
//
// The release is resolved fresh on every run from the upstream `latest` channel:
// nothing is pinned in this file, so a build never fails just because upstream
// pruned or renamed a release. zhongfly/mpv-winbuild drops old releases
// continuously, and a committed tag therefore bought no reproducibility anyway -
// it decayed into a permanent 404 that forced a `latest` fallback (and its
// warning) on every single run while the shipped DLL was already whatever
// `latest` happened to be.
//
// The bytes are still verified, just against the source of truth for the
// download rather than a hash copied into this repo: GitHub publishes a
// per-asset `digest` (`sha256:<hex>`) in the release API response, and the
// archive must match it exactly, in addition to the size floors and the
// asset-name patterns below. A release asset without a digest is refused
// outright - an archive we cannot verify is never installed.
//
// The deliberate trade: builds are no longer byte-for-byte reproducible, and a
// future upstream build can change behaviour under us. That is the owner's
// explicit choice - shipping the current mpv beats a build that breaks whenever
// upstream tidies its release list. MPV_TAG exists to pin a single run when
// reproducing an old report or when a new mpv misbehaves; it is an escape
// hatch, not a policy.
//
// Mirror support: set MPV_RELEASES_URL to a GitHub-compatible releases API base
// (for example a DrPlay-controlled mirror repo). Asset names, digest
// verification and the size floors still apply; this only changes where metadata
// and archives are fetched from.
//
// Requires: Node >= 18, Windows.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  copyFileSync,
  statSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// METADATA — upstream release channel + asset sanity checks.
// ---------------------------------------------------------------------------
// `latest` is the only supported channel. Upstream prunes releases, so any
// pinned tag eventually 404s and turns every build into a warning-then-fallback;
// tracking `latest` removes that failure mode instead of relabelling it.
const RELEASE_CHANNEL = "latest";
const MPV_WINBUILD_RELEASES_URL =
  (process.env.MPV_RELEASES_URL || "").trim() ||
  "https://api.github.com/repos/zhongfly/mpv-winbuild/releases";

// Asset-name patterns narrow "some .7z in the release" to the exact artifact
// family we want; the size floors below catch an archive that extracted to a
// stub. Both are cheap structural checks that survive a version bump, unlike a
// hash of a specific build.
const MPV_ASSET_PATTERN = /^mpv-x86_64-\d{8}-git-[0-9a-f]+\.7z$/;
const MIN_MPV_EXE_BYTES = 100 * 1024 * 1024;

const LIBMPV_ASSET_PATTERN = /^mpv-dev-x86_64-\d{8}-git-[0-9a-f]+\.7z$/;
const MIN_LIBMPV_DLL_BYTES = 80 * 1024 * 1024;

// 7-Zip standalone console extractor used to unpack both archives. The same
// release bytes are published on two hosts: the versioned GitHub release asset
// (ip7z/7zip is Igor Pavlov's own org) and the rolling www.7-zip.org/a/7zr.exe
// URL. The GitHub asset is tried first because www.7-zip.org intermittently
// fails DNS resolution from GitHub-hosted runners (`curl: (6) Could not resolve
// host`), and that failure used to abort the build here - before the mpv
// release was even looked up - so every re-run looked like a random flake.
// Both hosts must reproduce the SAME pin below: a mismatch is never silently
// absorbed, because a republished or tampered file has exactly that signature,
// and falling through quietly would hide it. Measured 2026-10-29 ->
// "7-Zip (r) 26.04 (x86)". When 7-Zip publishes a new r-build, re-download,
// re-measure and update SEVENZIP_SHA256 + SEVENZIP_BYTES (and the release tag),
// so the script fails loudly instead of executing an unverified binary.
const SEVENZIP_RELEASE_TAG = "26.04";
const SEVENZIP_URLS = [
  `https://github.com/ip7z/7zip/releases/download/${SEVENZIP_RELEASE_TAG}/7zr.exe`,
  "https://www.7-zip.org/a/7zr.exe",
];
const SEVENZIP_SHA256 =
  "256feca8e274e5da655e2a284fabafd9f554365eb164862089dacd4e8276d282";
const SEVENZIP_BYTES = 602624;
// ---------------------------------------------------------------------------

const DOWNLOAD_MAX_TIME_SECS = 1800;
const CURL_RETRIES = 5;
const HTTP_TIMEOUT_SECS = 60;
const SIDECAR_RELPATH = join(
  "src-tauri",
  "bin",
  "mpv-x86_64-pc-windows-msvc.exe",
);
const LIBMPV_DLL_RELPATH = join("src-tauri", "bin", "libmpv-2.dll");

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const workDir = join(tmpdir(), "drplay-mpv-fetch");

const TOOLS_DIR = join(tmpdir(), "drplay-mpv-tools");

const ARTIFACTS = {
  libmpv: {
    key: "libmpv",
    label: "libmpv DLL",
    path: join(repoRoot, LIBMPV_DLL_RELPATH),
    pattern: LIBMPV_ASSET_PATTERN,
    minBytes: MIN_LIBMPV_DLL_BYTES,
    member: "libmpv-2.dll",
  },
  sidecar: {
    key: "sidecar",
    label: "mpv sidecar",
    path: join(repoRoot, SIDECAR_RELPATH),
    pattern: MPV_ASSET_PATTERN,
    minBytes: MIN_MPV_EXE_BYTES,
    member: "mpv.exe",
  },
};

const MODE_FLAGS = new Set([
  "--force",
  "--with-sidecar",
  "--sidecar",
  "--libmpv-only",
]);

class Abort extends Error {}

function fail(stage, error) {
  console.error(`[fetch-mpv] ${stage} failed: ${error}`);
  throw new Abort();
}

function sha256Of(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

// Single spawn of curl.exe. Returns null on success, or a short human-readable
// reason on failure (spawn error / non-zero exit incl. stderr). Callers that
// must abort wrap it in curl(); callers that want to try another source use the
// reason to build a diagnostic instead of dying on the first miss.
function tryCurl(url, outFile, timeoutSecs) {
  const result = spawnSync(
    "curl.exe",
    [
      "-L",
      "--fail",
      "--silent",
      "--show-error",
      "--retry",
      String(CURL_RETRIES),
      "--retry-delay",
      "2",
      "--retry-all-errors",
      "--max-time",
      String(timeoutSecs),
      "-A",
      "drplay-fetch",
      ...(process.env.GITHUB_TOKEN
        ? ["-H", `Authorization: Bearer ${process.env.GITHUB_TOKEN}`]
        : []),
      "-o",
      outFile,
      url,
    ],
    { timeout: (timeoutSecs + CURL_RETRIES * 2) * 1000 },
  );
  // Deliberately never echo the argument list: it may carry GITHUB_TOKEN.
  if (result.error) return result.error.message;
  if (result.status !== 0)
    return `curl exited ${result.status}: ${result.stderr}`;
  return null;
}

function curl(url, outFile, timeoutSecs) {
  const error = tryCurl(url, outFile, timeoutSecs);
  if (error) fail("download", `${url}: ${error}`);
}

// curl repeats its stderr once per --retry attempt, so a single failure can be a
// dozen physical lines saying the same thing. The per-source 7zr diagnostics are
// meant to be scanned in a CI log one source per line, so identical lines are
// collapsed (order kept, nothing dropped); curl() itself keeps the raw message.
function oneLine(message) {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return [...new Set(lines)].join(" ");
}

function downloadVerified(asset) {
  const archivePath = join(workDir, asset.name);
  curl(asset.browser_download_url, archivePath, DOWNLOAD_MAX_TIME_SECS);
  const bytes = statSync(archivePath).size;
  if (bytes !== asset.size) {
    fail(
      "download",
      `${asset.name}: size mismatch got ${bytes} bytes, expected ${asset.size} (url ${asset.browser_download_url})`,
    );
  }
  const sha = sha256Of(archivePath);
  // findAsset() refuses a release asset without a digest, so this comparison is
  // the normal path rather than an optional extra. Comparing the full
  // `sha256:<hex>` string also rejects a digest of any other algorithm.
  if (asset.digest !== `sha256:${sha}`) {
    fail(
      "download",
      `${asset.name}: GitHub asset digest ${asset.digest} does not match downloaded content sha256:${sha} (url ${asset.browser_download_url})`,
    );
  }
  return { archivePath, sha };
}

function fetchRelease(url) {
  const tmp = join(workDir, "release.json");
  const result = spawnSync(
    "curl.exe",
    [
      "-L",
      "--fail",
      "--silent",
      "--show-error",
      "--retry",
      String(CURL_RETRIES),
      "--retry-delay",
      "2",
      "--max-time",
      String(HTTP_TIMEOUT_SECS),
      "-A",
      "drplay-fetch",
      ...(process.env.GITHUB_TOKEN
        ? ["-H", `Authorization: Bearer ${process.env.GITHUB_TOKEN}`]
        : []),
      "-w",
      "%{http_code}",
      "-o",
      tmp,
      url,
    ],
    {
      timeout: (HTTP_TIMEOUT_SECS + CURL_RETRIES * 2) * 1000,
      encoding: "utf8",
    },
  );
  if (result.error) fail("release lookup", `${url}: ${result.error.message}`);
  const httpCode = Number((result.stdout || "").trim());
  if (result.status !== 0) {
    if (httpCode === 404 || httpCode === 410) return null;
    fail(
      "release lookup",
      `${url}: curl exited ${result.status}: ${result.stderr}`,
    );
  }
  return JSON.parse(readFileSync(tmp, "utf8"));
}

// Resolves the upstream release to install from. The default channel is
// `latest`, resolved fresh on every run so the script can never depend on a tag
// that upstream may have pruned. MPV_TAG narrows this to one specific release
// for a single run (reproducing an old bug report, or backing out of a new mpv
// that broke playback).
//
// A manually requested tag that upstream no longer serves is a dead end, not a
// reason to fail a build: the caller wanted a specific build that no longer
// exists, and the newest build is still a valid thing to ship, so we warn
// loudly and continue on `latest`. Only a failed `latest` lookup is fatal.
function resolveRelease() {
  const requested = process.env.MPV_TAG?.trim() || RELEASE_CHANNEL;
  const isChannel = requested === RELEASE_CHANNEL;

  let release = fetchRelease(
    isChannel
      ? `${MPV_WINBUILD_RELEASES_URL}/latest`
      : `${MPV_WINBUILD_RELEASES_URL}/tags/${requested}`,
  );

  let fellBackToLatest = false;
  if (!release && !isChannel) {
    console.warn(
      `[fetch-mpv] WARNING: requested tag ${requested} is gone from upstream (pruned).`,
    );
    console.warn(
      "[fetch-mpv] WARNING: falling back to the newest upstream build; unset MPV_TAG to track the latest channel, " +
        "or pass a tag that still exists to pin this run.",
    );
    fellBackToLatest = true;
    release = fetchRelease(`${MPV_WINBUILD_RELEASES_URL}/latest`);
  }

  if (!release) {
    fail(
      "release lookup",
      `no release returned by ${isChannel ? `${MPV_WINBUILD_RELEASES_URL}/latest` : `${MPV_WINBUILD_RELEASES_URL}/tags/${requested}`} (404/410)` +
        (fellBackToLatest
          ? ` and the fallback ${MPV_WINBUILD_RELEASES_URL}/latest also returned 404/410`
          : ""),
    );
  }
  if (typeof release.tag_name !== "string" || !Array.isArray(release.assets)) {
    fail(
      "release lookup",
      `unexpected GitHub API response (tag ${release.tag_name ?? "unknown"}, releases url ${MPV_WINBUILD_RELEASES_URL})`,
    );
  }
  if (fellBackToLatest) {
    console.warn(
      `[fetch-mpv] WARNING: resolved ${release.tag_name} from the latest channel instead.`,
    );
  }
  return release;
}

function findAsset(release, artifact) {
  const asset = release.assets.find((candidate) =>
    artifact.pattern.test(candidate.name),
  );
  if (!asset) {
    fail(
      "release lookup",
      `no ${artifact.pattern} asset in release ${release.tag_name} (releases url ${MPV_WINBUILD_RELEASES_URL})`,
    );
  }
  // The digest is the only thing that proves the archive is the bytes GitHub
  // describes, and it is the sole substitute for the old committed hash. There
  // is no safe default when it is missing, so refuse loudly: a release that
  // cannot be verified is a release we do not ship.
  if (!asset.digest) {
    fail(
      "download",
      `release ${release.tag_name} publishes ${asset.name} without an asset digest; ` +
        `refusing to install an unverified archive (url ${asset.browser_download_url}). ` +
        "Wait for the next upstream release or point MPV_RELEASES_URL at a mirror that publishes digests.",
    );
  }
  return asset;
}

// Downloads the pinned 7-Zip console extractor and verifies it before any
// execution. Cached in a temp tools dir across runs, re-verified on every use.
// The cache is trusted only on an exact size AND sha match, so no code path can
// hand back an unverified binary; anything else is deleted and re-downloaded.
function ensureSevenZip() {
  mkdirSync(TOOLS_DIR, { recursive: true });
  const sevenZipPath = join(TOOLS_DIR, "7zr.exe");
  if (existsSync(sevenZipPath)) {
    const cachedBytes = statSync(sevenZipPath).size;
    const cachedSha =
      cachedBytes === SEVENZIP_BYTES ? sha256Of(sevenZipPath) : null;
    if (cachedBytes === SEVENZIP_BYTES && cachedSha === SEVENZIP_SHA256) {
      console.log(
        `[fetch-mpv] 7zr cached and verified: sha256 ${cachedSha} (${cachedBytes} bytes)`,
      );
      return sevenZipPath;
    }
    console.warn(
      `[fetch-mpv] WARNING: cached 7zr at ${sevenZipPath} does not match the pin ` +
        `(got ${cachedBytes} bytes${cachedSha ? `, sha256 ${cachedSha}` : ""}, ` +
        `expected ${SEVENZIP_BYTES} bytes / sha256 ${SEVENZIP_SHA256}); deleting it`,
    );
    rmSync(sevenZipPath, { force: true });
  }

  const attempts = [];
  for (const url of SEVENZIP_URLS) {
    // A failed `curl -o` can leave a partial file behind, and a stale file must
    // never be mistaken for the verified download below.
    rmSync(sevenZipPath, { force: true });

    const downloadError = tryCurl(url, sevenZipPath, HTTP_TIMEOUT_SECS);
    if (downloadError) {
      const reason = oneLine(downloadError);
      attempts.push(`${url} -> ${reason}`);
      console.warn(
        `[fetch-mpv] WARNING: 7zr download from ${url} failed (${reason}); trying next source`,
      );
      continue;
    }

    const bytes = statSync(sevenZipPath).size;
    if (bytes !== SEVENZIP_BYTES) {
      attempts.push(
        `${url} -> size mismatch: got ${bytes} bytes, expected ${SEVENZIP_BYTES}`,
      );
      console.warn(
        `[fetch-mpv] WARNING: 7zr from ${url} has ${bytes} bytes, expected ${SEVENZIP_BYTES}; trying next source`,
      );
      continue;
    }

    const sha = sha256Of(sevenZipPath);
    if (sha !== SEVENZIP_SHA256) {
      // Supply-chain signal, not a transient failure: this host served bytes
      // that do not match the pin. Warn loudly even if the next source works,
      // so a republished or tampered asset is visible in the build log.
      attempts.push(
        `${url} -> sha256 mismatch: got ${sha}, expected ${SEVENZIP_SHA256}`,
      );
      console.warn(
        `[fetch-mpv] WARNING: 7zr from ${url} has sha256 ${sha}, expected ${SEVENZIP_SHA256}. ` +
          "This is a supply-chain signal (republished or tampered asset), not a retryable error; trying next source",
      );
      continue;
    }

    console.log(
      `[fetch-mpv] 7zr verified from ${url}: sha256 ${sha} (${bytes} bytes)`,
    );
    return sevenZipPath;
  }

  fail(
    "7zr download",
    `no source served the pinned 7zr.exe (${SEVENZIP_BYTES} bytes, sha256 ${SEVENZIP_SHA256}).\n` +
      `  attempts:\n${attempts.map((attempt) => `    - ${attempt}`).join("\n")}\n` +
      "  If 7-Zip published a new r-build, re-download 7zr.exe, re-measure its " +
      "size + sha256 and update SEVENZIP_SHA256 + SEVENZIP_BYTES (and " +
      "SEVENZIP_RELEASE_TAG for the GitHub asset) in the METADATA block.",
  );
}

function extractMember(sevenZipPath, archivePath, member, outDir) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const result = spawnSync(
    sevenZipPath,
    ["e", archivePath, "-o" + outDir, member, "-y"],
    {
      timeout: 10 * 60 * 1000,
    },
  );
  if (result.error) fail("extract", `7zr.exe: ${result.error.message}`);
  if (result.status !== 0)
    fail(
      "extract",
      `7zr.exe exited ${result.status} extracting ${member} from ${archivePath}: ${result.stderr}`,
    );
  const extractedPath = join(outDir, member);
  if (!existsSync(extractedPath))
    fail("extract", `${member} missing from ${archivePath}`);
  return extractedPath;
}

function installArtifact(artifact, release, sevenZipPath) {
  const asset = findAsset(release, artifact);
  console.log(
    `[fetch-mpv] ${artifact.label}: release ${release.tag_name} -> ${asset.name} (${Math.round(asset.size / 1048576)}MB)`,
  );

  const { archivePath, sha } = downloadVerified(asset);
  console.log(
    `[fetch-mpv] ${artifact.label} archive verified against GitHub asset digest: sha256:${sha} (${asset.name}, tag ${release.tag_name})`,
  );

  const extractedPath = extractMember(
    sevenZipPath,
    archivePath,
    artifact.member,
    join(workDir, "out", artifact.key),
  );
  const extractedBytes = statSync(extractedPath).size;
  if (extractedBytes < artifact.minBytes) {
    fail(
      "extract",
      `${artifact.member} suspiciously small (${extractedBytes} bytes, expected at least ${artifact.minBytes}, tag ${release.tag_name})`,
    );
  }
  mkdirSync(dirname(artifact.path), { recursive: true });
  copyFileSync(extractedPath, artifact.path);
  // Nothing is pinned in this repo any more, so this line is the entire audit
  // trail: it records which upstream build shipped, from which archive, and the
  // digest it was verified against. Quote it in bug reports.
  console.log(
    `[fetch-mpv] ${artifact.label}: installed ${artifact.path} ` +
      `(${Math.round(statSync(artifact.path).size / 1048576)}MB) from ${asset.name} ` +
      `tag ${release.tag_name} verified sha256:${sha}`,
  );
}

function parseMode(argv) {
  for (const arg of argv.filter((value) => value.startsWith("--"))) {
    if (!MODE_FLAGS.has(arg))
      fail(
        "args",
        `unknown flag ${arg}; usage: node scripts/fetch-mpv.mjs [--libmpv-only | --with-sidecar] [--force]`,
      );
  }
  const wantsSidecar =
    argv.includes("--with-sidecar") || argv.includes("--sidecar");
  if (wantsSidecar && argv.includes("--libmpv-only")) {
    fail("args", "--with-sidecar and --libmpv-only are mutually exclusive");
  }
  return wantsSidecar ? "both" : "libmpv";
}

function main() {
  if (process.platform !== "win32") {
    fail(
      "platform",
      "this script downloads a Windows mpv build; run it on Windows",
    );
  }

  const force = process.argv.includes("--force");
  const mode = parseMode(process.argv.slice(2));
  const selected =
    mode === "both"
      ? [ARTIFACTS.libmpv, ARTIFACTS.sidecar]
      : [ARTIFACTS.libmpv];
  const modeLabel = selected.map((artifact) => artifact.label).join(" + ");
  console.log(`[fetch-mpv] mode: ${mode} (${modeLabel})`);

  const pending = [];
  for (const artifact of selected) {
    if (!existsSync(artifact.path)) {
      pending.push(artifact);
      continue;
    }
    if (force) {
      pending.push(artifact);
      continue;
    }
    const bytes = statSync(artifact.path).size;
    if (bytes < artifact.minBytes) {
      fail(
        "verify",
        `${artifact.label} present at ${artifact.path} but only ${bytes} bytes (expected at least ${artifact.minBytes}); delete it or run --force to refresh it to the newest upstream build`,
      );
    }
    console.log(
      `[fetch-mpv] ${artifact.label} already present: ${artifact.path}`,
    );
  }

  if (pending.length === 0) {
    console.log(
      `[fetch-mpv] ${modeLabel} up to date (--force refreshes to the newest upstream build)`,
    );
    return;
  }

  mkdirSync(workDir, { recursive: true });
  const sevenZipPath = ensureSevenZip();
  const release = resolveRelease();
  for (const artifact of pending) {
    installArtifact(artifact, release, sevenZipPath);
  }
  console.log(`[fetch-mpv] done (${pending.map((a) => a.label).join(", ")})`);
}

try {
  main();
  process.exitCode = 0;
} catch (error) {
  if (!(error instanceof Abort)) {
    console.error(`[fetch-mpv] unexpected failure: ${error?.stack ?? error}`);
  }
  process.exitCode = 1;
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
