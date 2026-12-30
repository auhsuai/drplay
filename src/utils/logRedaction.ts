// Central frontend log/error redaction. Mirrors src-tauri/src/log_redaction.rs:
// external URLs, hosts/domains, source names, headers and credentials are
// hidden from logs and user-facing errors while internal dev URLs
// (localhost / tauri.localhost) stay intact. Kept dependency-free so every
// surface (errorLog, toasts, API wrappers, workers) can import it without
// pulling Dexie or breaking partial errorLog mocks.

export const ALIAS_VIDEO_SOURCE_1 = "video-source-1";
export const ALIAS_VIDEO_SOURCE_2 = "video-source-2";
export const ALIAS_SPORTS_SOURCE_1 = "sports-source-1";
export const ALIAS_SPORTS_SOURCE_2 = "sports-source-2";
export const ALIAS_SPORTS_SOURCE_3 = "sports-source-3";
export const ALIAS_SPORTS_SOURCE_4 = "sports-source-4";
export const REDACTED_URL = "<redacted-url>";
export const REDACTED_DOMAIN = "<redacted-domain>";
export const REDACTED = "<redacted>";
const REDACTED_UNSERIALIZABLE = "[REDACTED_UNSERIALIZABLE]";
const REDACTED_DEPTH = "[REDACTED_DEPTH]";
const REDACTED_TRUNCATED = "[REDACTED_TRUNCATED]";

const MAX_ARG_DEPTH = 8;
const MAX_ARG_ITEMS = 200;

// Legacy anti-leak patterns (Google Drive ids/tokens/local proxy links). Their
// exact output formats are asserted by existing tests.
const LEGACY_SENSITIVE_PATTERNS: {
  re: RegExp;
  redact: (match: string, prefix: string) => string;
}[] = [
  {
    re: /http:\/\/127\.0\.0\.1:\d+\/[^\s"']*/g,
    redact: () => "[REDACTED_LINK]",
  },
  {
    re: /https:\/\/www\.googleapis\.com\/drive\/v3\/files\/[^\s"']*/g,
    redact: () => "[REDACTED_LINK]",
  },
  {
    re: /([?&]?)id=[a-zA-Z0-9._+/=-]+/g,
    redact: (_m, p) => `${p}id=[REDACTED_ID]`,
  },
  {
    re: /([?&]?)(?:dbId|driveFileId|fileId|folder)=[a-zA-Z0-9._+/=-]+/g,
    redact: (_m, p) => `${p}[REDACTED_ID]`,
  },
  {
    re: /([?&]?)access_token=[a-zA-Z0-9._+/=-]+/g,
    redact: () => "[REDACTED_TOKEN]",
  },
  {
    re: /([?&]?)refresh_token=[a-zA-Z0-9._+/=-]+/g,
    redact: () => "[REDACTED_TOKEN]",
  },
  {
    re: /([?&]?)token=[a-zA-Z0-9._+/=-]+/g,
    redact: () => "[REDACTED_TOKEN]",
  },
  {
    re: /([?&]?)upload_id=[a-zA-Z0-9._+/=-]+/g,
    redact: () => "[REDACTED_ID]",
  },
  {
    re: /([?&]?)api[_-]?key=[a-zA-Z0-9._+/=-]+/g,
    redact: () => "[REDACTED_TOKEN]",
  },
  {
    re: /Authorization:\s*(?:Bearer\s+)?[a-zA-Z0-9._+/=-]+/gi,
    redact: () => "Authorization: [REDACTED_TOKEN]",
  },
  {
    re: /Bearer\s+[a-zA-Z0-9._+/=-]+/gi,
    redact: () => "Bearer [REDACTED_TOKEN]",
  },
];

const KNOWN_TOKENS: ReadonlyArray<readonly [string, string]> = [
  ["sieutamphim", ALIAS_VIDEO_SOURCE_2],
  ["abyssplayer", ALIAS_VIDEO_SOURCE_2],
  ["kkphimplayer", ALIAS_VIDEO_SOURCE_2],
  ["totalsportek", ALIAS_SPORTS_SOURCE_4],
  ["streamfree", ALIAS_VIDEO_SOURCE_1],
  ["abysscdn", ALIAS_VIDEO_SOURCE_2],
  ["livescore", ALIAS_SPORTS_SOURCE_3],
  ["footybite", ALIAS_SPORTS_SOURCE_2],
  ["fsportshd", ALIAS_SPORTS_SOURCE_4],
  ["kingdome", ALIAS_SPORTS_SOURCE_4],
  ["minimus", ALIAS_SPORTS_SOURCE_4],
  ["minigus", ALIAS_SPORTS_SOURCE_4],
  ["clapper", ALIAS_SPORTS_SOURCE_4],
  ["hhpanda", ALIAS_VIDEO_SOURCE_1],
  ["dovomin", ALIAS_SPORTS_SOURCE_4],
  ["sssrr", ALIAS_VIDEO_SOURCE_2],
  ["espn", ALIAS_SPORTS_SOURCE_1],
];

const COMMON_TLDS = new Set([
  "com",
  "net",
  "org",
  "io",
  "co",
  "vn",
  "gd",
  "st",
  "vip",
  "site",
  "tech",
  "cloud",
  "art",
  "pro",
  "xyz",
  "info",
  "me",
  "tv",
  "app",
  "dev",
  "cyou",
  "icu",
  "ink",
  "gg",
  "to",
  "cc",
  "be",
  "uk",
  "us",
  "fr",
  "de",
  "es",
  "it",
  "ca",
  "au",
  "ru",
  "in",
  "nl",
  "pl",
  "br",
  "jp",
  "kr",
  "cn",
  "hk",
  "sg",
  "th",
  "id",
  "my",
  "ph",
  "eu",
  "ch",
  "se",
  "no",
  "dk",
  "fi",
  "at",
  "cz",
  "pt",
  "gr",
  "tr",
  "ir",
  "pk",
  "bd",
  "link",
  "live",
  "online",
  "top",
  "club",
  "world",
  "store",
  "shop",
  "fun",
  "space",
  "website",
  "host",
  "press",
  "digital",
  "media",
  "game",
  "games",
  "life",
  "soccer",
  "is",
  "lc",
  "ly",
  "am",
  "fm",
  "ag",
  "ai",
  "so",
  "sh",
  "ac",
  "ms",
  "gy",
  "tk",
  "ml",
  "ga",
  "cf",
  "gq",
  "best",
  "download",
  "stream",
  "win",
  "bid",
  "loan",
  "date",
  "review",
  "trade",
  "work",
  "click",
  "country",
  "example",
  "test",
  "invalid",
]);

function isAsciiAlnumCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isUrlDelimiter(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f" ||
    ch === "\v" ||
    ch === ")" ||
    ch === "}" ||
    ch === '"' ||
    ch === "'" ||
    ch === "<" ||
    ch === ">" ||
    ch === "`" ||
    ch === "|" ||
    /\s/.test(ch)
  );
}

function findUrlDelimiterIndex(input: string, from: number): number {
  for (let i = from; i < input.length; i++) {
    if (isUrlDelimiter(input[i] ?? "")) return i;
  }
  return -1;
}

function findNextScheme(
  input: string,
  from: number,
): { start: number; schemeLen: number } | null {
  for (let i = from; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code === 104 || code === 72) {
      if (input.slice(i, i + 8).toLowerCase() === "https://") {
        return { start: i, schemeLen: 8 };
      }
      if (input.slice(i, i + 7).toLowerCase() === "http://") {
        return { start: i, schemeLen: 7 };
      }
    }
  }
  return null;
}

function isInternalHost(host: string): boolean {
  const normalized = host
    .trim()
    .replace(/^\[+|\]+$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "tauri.localhost" ||
    normalized === "::1" ||
    normalized.endsWith(".tauri.localhost")
  );
}

function aliasForHost(host: string): string | null {
  const normalized = host.trim().replace(/\.+$/, "").toLowerCase();
  if (normalized === "") return null;
  const labels = normalized.split(".");
  const labelContains = (needle: string): boolean =>
    labels.some((label) => label.includes(needle));
  const hostIs = (domain: string): boolean =>
    normalized === domain || normalized.endsWith(`.${domain}`);

  if (hostIs("hhpanda.st") || hostIs("streamfree.vip")) {
    return ALIAS_VIDEO_SOURCE_1;
  }
  if (
    hostIs("abysscdn.com") ||
    hostIs("sssrr.org") ||
    hostIs("short.icu") ||
    hostIs("short.ink") ||
    hostIs("abyssplayer.com") ||
    labelContains("kkphimplayer")
  ) {
    return ALIAS_VIDEO_SOURCE_2;
  }
  const last = labels[labels.length - 1] ?? "";
  if (
    last.length >= 2 &&
    last.length <= 12 &&
    /^[a-z]+$/.test(last) &&
    labels.some((label) => label.startsWith("sieutamphim"))
  ) {
    return ALIAS_VIDEO_SOURCE_2;
  }
  if (hostIs("espn.com") || hostIs("espncdn.com")) {
    return ALIAS_SPORTS_SOURCE_1;
  }
  if (
    hostIs("footybite.gd") ||
    hostIs("footybite.soccer") ||
    hostIs("footybite.is")
  ) {
    return ALIAS_SPORTS_SOURCE_2;
  }
  if (hostIs("livescore.com")) return ALIAS_SPORTS_SOURCE_3;
  if (hostIs("totalsportek10.com") || hostIs("dovomin.cyou")) {
    return ALIAS_SPORTS_SOURCE_4;
  }
  if (
    [
      "totalsportek",
      "dovomin",
      "kingdome",
      "clapper",
      "minimus",
      "minigus",
      "fsportshd",
    ].some((needle) => labelContains(needle))
  ) {
    return ALIAS_SPORTS_SOURCE_4;
  }
  return null;
}

function hostOfUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname;
    return host ? host.replace(/^\[+|\]+$/g, "").toLowerCase() : null;
  } catch {
    // Fallback parser for malformed URLs (same rules as Rust host_of_url).
  }
  const schemeIdx = raw.indexOf("://");
  const afterScheme = schemeIdx >= 0 ? raw.slice(schemeIdx + 3) : raw;
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  if (hostPort === "") return null;
  let host: string;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    host = close >= 0 ? hostPort.slice(1, close) : "";
  } else {
    host = hostPort.split(":")[0] ?? hostPort;
  }
  const cleaned = host.replace(/\.+$/, "").toLowerCase();
  return cleaned === "" ? null : cleaned;
}

function restorePlaceholders(
  text: string,
  preserved: readonly string[],
): string {
  let out = text;
  for (let i = 0; i < preserved.length; i++) {
    const marker = `\u0001${String(i)}\u0002`;
    if (out.includes(marker)) {
      out = out.split(marker).join(preserved[i] ?? "");
    }
  }
  return out;
}

function isTrailingPunctuation(ch: string): boolean {
  return ch === "." || ch === "," || ch === ";" || ch === ":";
}

// Protects internal dev URLs (localhost / tauri.localhost) before the legacy
// patterns run so their query/path (including harmless '?token=' test values)
// survive exactly. 127.0.0.1 is deliberately NOT protected here: the legacy
// local-proxy pattern must still redact proxy URLs that carry capability
// tokens.
function protectInternalSchemeUrls(input: string, preserved: string[]): string {
  let out = "";
  let cursor = 0;
  for (;;) {
    const found = findNextScheme(input, cursor);
    if (found === null) break;
    const { start, schemeLen } = found;
    out += input.slice(cursor, start);
    const delimiterIdx = findUrlDelimiterIndex(input, start + schemeLen);
    const rawEnd = delimiterIdx >= 0 ? delimiterIdx : input.length;
    let trimmedEnd = rawEnd;
    while (
      trimmedEnd > start + schemeLen &&
      isTrailingPunctuation(input[trimmedEnd - 1] ?? "")
    ) {
      trimmedEnd -= 1;
    }
    const rawUrl = input.slice(start, trimmedEnd);
    const host = hostOfUrl(rawUrl);
    if (
      host !== null &&
      isInternalHost(host) &&
      host !== "127.0.0.1" &&
      host !== "::1"
    ) {
      out += `\u0001${String(preserved.length)}\u0002`;
      preserved.push(rawUrl);
      out += input.slice(trimmedEnd, rawEnd);
    } else {
      out += input.slice(start, rawEnd);
    }
    cursor = rawEnd;
  }
  out += input.slice(cursor);
  return out;
}

function redactSchemeUrls(input: string, preserved: string[]): string {
  let out = "";
  let cursor = 0;
  for (;;) {
    const found = findNextScheme(input, cursor);
    if (found === null) break;
    const { start, schemeLen } = found;
    out += input.slice(cursor, start);
    const delimiterIdx = findUrlDelimiterIndex(input, start + schemeLen);
    const rawEnd = delimiterIdx >= 0 ? delimiterIdx : input.length;
    let trimmedEnd = rawEnd;
    while (
      trimmedEnd > start + schemeLen &&
      isTrailingPunctuation(input[trimmedEnd - 1] ?? "")
    ) {
      trimmedEnd -= 1;
    }
    const rawUrl = input.slice(start, trimmedEnd);
    const host = hostOfUrl(rawUrl);
    if (host !== null && isInternalHost(host)) {
      out += `\u0001${String(preserved.length)}\u0002`;
      preserved.push(rawUrl);
    } else if (host !== null) {
      out += aliasForHost(host) ?? REDACTED_URL;
    } else {
      out += REDACTED_URL;
    }
    out += input.slice(trimmedEnd, rawEnd);
    cursor = rawEnd;
  }
  out += input.slice(cursor);
  return out;
}

function isIpv4(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 4) return false;
  return parts.every(
    (part) =>
      part.length >= 1 &&
      part.length <= 3 &&
      /^[0-9]+$/.test(part) &&
      Number(part) <= 255,
  );
}

function isCommonDomain(token: string): boolean {
  if (!token.includes(".") || token.startsWith(".") || token.endsWith(".")) {
    return false;
  }
  const labels = token.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (
      label.length === 0 ||
      label.length > 63 ||
      label.startsWith("-") ||
      label.endsWith("-") ||
      !/^[A-Za-z0-9-]+$/.test(label)
    ) {
      return false;
    }
  }
  const last = (labels[labels.length - 1] ?? "").toLowerCase();
  return (
    last.length >= 2 &&
    last.length <= 24 &&
    /^[a-z]+$/.test(last) &&
    COMMON_TLDS.has(last)
  );
}

function spanAfterHost(input: string, hostEnd: number): number {
  let end = hostEnd;
  if (input[end] === ":") {
    let portEnd = end + 1;
    while (
      portEnd < input.length &&
      input.charCodeAt(portEnd) >= 48 &&
      input.charCodeAt(portEnd) <= 57
    ) {
      portEnd += 1;
    }
    if (portEnd > end + 1) end = portEnd;
  }
  if (input[end] === "/" || input[end] === "?" || input[end] === "#") {
    const delimiterIdx = findUrlDelimiterIndex(input, end);
    end = delimiterIdx >= 0 ? delimiterIdx : input.length;
  }
  return end;
}

function redactBareHosts(input: string): string {
  let out = "";
  let index = 0;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (!isAsciiAlnumCode(code)) {
      out += input.charAt(index);
      index += 1;
      continue;
    }
    const start = index;
    let scanEnd = index;
    while (scanEnd < input.length) {
      const c = input[scanEnd] ?? "";
      const cc = input.charCodeAt(scanEnd);
      if (isAsciiAlnumCode(cc) || c === "." || c === "-") {
        scanEnd += 1;
      } else {
        break;
      }
    }
    let tokenEnd = scanEnd;
    while (
      tokenEnd > start &&
      (input[tokenEnd - 1] === "." || input[tokenEnd - 1] === "-")
    ) {
      tokenEnd -= 1;
    }
    const token = input.slice(start, tokenEnd);
    const suffix = input.slice(tokenEnd, scanEnd);
    const lower = token.toLowerCase();

    if (isInternalHost(lower)) {
      const end = spanAfterHost(input, tokenEnd);
      out += input.slice(start, end);
      index = end;
      continue;
    }

    if (isIpv4(token)) {
      let hostOnlyEnd = tokenEnd;
      if (input[hostOnlyEnd] === ":") {
        let portEnd = hostOnlyEnd + 1;
        while (
          portEnd < input.length &&
          input.charCodeAt(portEnd) >= 48 &&
          input.charCodeAt(portEnd) <= 57
        ) {
          portEnd += 1;
        }
        if (portEnd > hostOnlyEnd + 1) hostOnlyEnd = portEnd;
      }
      const hasPath =
        input[hostOnlyEnd] === "/" ||
        input[hostOnlyEnd] === "?" ||
        input[hostOnlyEnd] === "#";
      if (hasPath) {
        const delimiterIdx = findUrlDelimiterIndex(input, hostOnlyEnd);
        const rawEnd = delimiterIdx >= 0 ? delimiterIdx : input.length;
        let end = rawEnd;
        while (
          end > hostOnlyEnd &&
          isTrailingPunctuation(input[end - 1] ?? "")
        ) {
          end -= 1;
        }
        out += REDACTED_URL;
        out += input.slice(end, rawEnd);
        index = rawEnd;
      } else {
        out += REDACTED_DOMAIN;
        if (hostOnlyEnd === tokenEnd) {
          out += suffix;
          index = scanEnd;
        } else {
          index = hostOnlyEnd;
        }
      }
      continue;
    }

    if (isCommonDomain(token)) {
      const alias = aliasForHost(lower);
      let hostOnlyEnd = tokenEnd;
      if (input[hostOnlyEnd] === ":") {
        let portEnd = hostOnlyEnd + 1;
        while (
          portEnd < input.length &&
          input.charCodeAt(portEnd) >= 48 &&
          input.charCodeAt(portEnd) <= 57
        ) {
          portEnd += 1;
        }
        if (portEnd > hostOnlyEnd + 1) hostOnlyEnd = portEnd;
      }
      const hasPath =
        input[hostOnlyEnd] === "/" ||
        input[hostOnlyEnd] === "?" ||
        input[hostOnlyEnd] === "#";
      const replacement = alias ?? (hasPath ? REDACTED_URL : REDACTED_DOMAIN);
      if (hasPath) {
        const delimiterIdx = findUrlDelimiterIndex(input, hostOnlyEnd);
        const rawEnd = delimiterIdx >= 0 ? delimiterIdx : input.length;
        let end = rawEnd;
        while (
          end > hostOnlyEnd &&
          isTrailingPunctuation(input[end - 1] ?? "")
        ) {
          end -= 1;
        }
        out += replacement;
        out += input.slice(end, rawEnd);
        index = rawEnd;
      } else {
        out += replacement;
        if (hostOnlyEnd === tokenEnd) {
          out += suffix;
          index = scanEnd;
        } else {
          index = hostOnlyEnd;
        }
      }
      continue;
    }

    out += token;
    out += suffix;
    index = scanEnd;
  }
  return out;
}

function redactHeaders(input: string): string {
  return input.replace(
    /\b(Set-Cookie|Cookie)\s*:\s*[^\r\n"']*/gi,
    (_match, key: string) => `${key}: ${REDACTED}`,
  );
}

function redactParams(input: string): string {
  return input.replace(
    /(^|[^A-Za-z0-9_-])(refresh_token|access_token|signature|password|api_key|apikey|token|pass|sig)\s*=\s*[^\s&;,\])}"']+/gi,
    (_match, prefix: string, key: string) => `${prefix}${key}=${REDACTED}`,
  );
}

function stripBareUserinfo(input: string): string {
  return input.replace(
    /(^|[^A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+:[^\s/@]+@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g,
    "$1",
  );
}

function replaceKnownTokens(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    let replaced = false;
    for (const [token, alias] of KNOWN_TOKENS) {
      if (
        i + token.length <= input.length &&
        input.slice(i, i + token.length).toLowerCase() === token
      ) {
        out += alias;
        i += token.length;
        replaced = true;
        break;
      }
    }
    if (replaced) continue;
    const codePoint = input.codePointAt(i);
    if (codePoint === undefined) break;
    const ch = String.fromCodePoint(codePoint);
    out += ch;
    i += ch.length;
  }
  return out;
}

function neutralizeReqwestPhrases(input: string): string {
  return input
    .replace(/error sending request for url/gi, "request failed for")
    .replace(/error sending request/gi, "request failed");
}

export function sanitizeString(str: string): string {
  if (typeof str !== "string") return "";
  if (str === "") return "";
  try {
    const preserved: string[] = [];
    let out = protectInternalSchemeUrls(str, preserved);
    for (const { re, redact } of LEGACY_SENSITIVE_PATTERNS) {
      // Reset lastIndex: global regexes are module-level and shared.
      re.lastIndex = 0;
      out = out.replace(re, (match, group1: string | undefined) =>
        redact(match, group1 ?? ""),
      );
    }
    out = redactSchemeUrls(out, preserved);
    out = stripBareUserinfo(out);
    out = redactBareHosts(out);
    out = redactHeaders(out);
    out = redactParams(out);
    out = replaceKnownTokens(out);
    out = neutralizeReqwestPhrases(out);
    return restorePlaceholders(out, preserved);
  } catch {
    // Redaction must never throw or leak raw input on failure.
    return REDACTED_UNSERIALIZABLE;
  }
}

const CIRCULAR_SENTINEL = new Error("circular reference");

function sanitizeError(
  arg: Error,
  depth: number,
  seen: WeakSet<object>,
): Error {
  const out = new Error(sanitizeString(arg.message));
  try {
    out.name = sanitizeString(arg.name);
  } catch {
    out.name = "Error";
  }
  try {
    if (typeof arg.stack === "string") {
      out.stack = sanitizeString(arg.stack);
    }
  } catch {
    // ignore unreadable stack getter
  }
  seen.add(arg);
  try {
    const hasCause = "cause" in arg;
    if (hasCause) {
      try {
        (out as Error & { cause?: unknown }).cause = sanitizeValue(
          (arg as Error & { cause?: unknown }).cause,
          depth + 1,
          seen,
        );
      } catch (err) {
        if (err === CIRCULAR_SENTINEL) throw err;
      }
    }
    const record = arg as unknown as Record<string, unknown>;
    for (const key of Object.keys(arg).slice(0, MAX_ARG_ITEMS)) {
      try {
        const cleanKey = sanitizeString(key);
        (out as unknown as Record<string, unknown>)[cleanKey] = sanitizeValue(
          record[key],
          depth + 1,
          seen,
        );
      } catch (err) {
        if (err === CIRCULAR_SENTINEL) throw err;
        // ignore unreadable custom property
      }
    }
  } finally {
    seen.delete(arg);
  }
  return out;
}

function sanitizeValue(
  arg: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof arg === "string") return sanitizeString(arg);
  if (arg === null || typeof arg !== "object") return arg;
  if (depth > MAX_ARG_DEPTH) return REDACTED_DEPTH;
  if (seen.has(arg)) throw CIRCULAR_SENTINEL;

  if (arg instanceof Error) return sanitizeError(arg, depth, seen);
  if (arg instanceof Date) return new Date(arg.getTime());
  if (arg instanceof RegExp) return arg;

  if (Array.isArray(arg)) {
    seen.add(arg);
    try {
      const out = arg
        .slice(0, MAX_ARG_ITEMS)
        .map((entry) => sanitizeValue(entry, depth + 1, seen));
      if (arg.length > MAX_ARG_ITEMS) out.push(REDACTED_TRUNCATED);
      return out;
    } finally {
      seen.delete(arg);
    }
  }

  if (arg instanceof Map) {
    seen.add(arg);
    try {
      const out = new Map<unknown, unknown>();
      let count = 0;
      for (const [k, v] of arg) {
        if (count >= MAX_ARG_ITEMS) break;
        out.set(
          sanitizeValue(k, depth + 1, seen),
          sanitizeValue(v, depth + 1, seen),
        );
        count += 1;
      }
      return out;
    } finally {
      seen.delete(arg);
    }
  }

  if (arg instanceof Set) {
    seen.add(arg);
    try {
      const out = new Set<unknown>();
      let count = 0;
      for (const entry of arg) {
        if (count >= MAX_ARG_ITEMS) break;
        out.add(sanitizeValue(entry, depth + 1, seen));
        count += 1;
      }
      return out;
    } finally {
      seen.delete(arg);
    }
  }

  seen.add(arg);
  try {
    const record = arg as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(arg).slice(0, MAX_ARG_ITEMS)) {
      try {
        const cleanKey = sanitizeString(key);
        out[cleanKey] = sanitizeValue(record[key], depth + 1, seen);
      } catch (err) {
        if (err === CIRCULAR_SENTINEL) throw err;
        out[sanitizeString(key)] = "[REDACTED_UNREADABLE]";
      }
    }
    return out;
  } finally {
    seen.delete(arg);
  }
}

export function sanitizeArg(arg: unknown): unknown {
  try {
    return sanitizeValue(arg, 0, new WeakSet());
  } catch (err) {
    if (err === CIRCULAR_SENTINEL || err instanceof Error) {
      return REDACTED_UNSERIALIZABLE;
    }
    return REDACTED_UNSERIALIZABLE;
  }
}
