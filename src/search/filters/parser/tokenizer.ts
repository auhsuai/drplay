import { lookupFieldAlias } from "../fields";
import type { FilterFieldId, FilterLanguage, RawToken } from "../types";

export function escapeQuoted(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function unescapeQuoted(text: string): string {
  return text.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

export function stripWrappingQuotes(value: string): {
  text: string;
  quoted: boolean;
} {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return { text: unescapeQuoted(trimmed.slice(1, -1)), quoted: true };
  }
  if (trimmed.startsWith('"')) {
    return { text: unescapeQuoted(trimmed.slice(1)), quoted: true };
  }
  return { text: trimmed, quoted: false };
}

/** Tokenizes a single-line filter query. Quotes preserve internal whitespace. */
export function tokenizeFilterInput(input: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i] ?? "")) i++;
    if (i >= input.length) break;
    const start = i;
    let inQuote = false;
    while (i < input.length) {
      const ch = input[i] ?? "";
      if (inQuote) {
        if (ch === "\\" && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (ch === '"') inQuote = false;
        i++;
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      i++;
    }
    const raw = input.slice(start, i);
    tokens.push({ raw, start, end: i, quoted: raw.startsWith('"') });
  }
  return tokens;
}

export function endsWithWhitespace(input: string): boolean {
  return input.length > 0 && /\s/.test(input[input.length - 1] ?? "");
}

const FIELD_UNIT_TOKENS: Partial<Record<FilterFieldId, readonly string[]>> = {
  size: ["b", "kb", "mb", "gb", "tb"],
  duration: ["s", "sec", "m", "min", "h", "hr"],
  bitrate: ["k", "kbps"],
  bitdepth: ["b", "bit", "bits"],
  samplerate: ["k", "khz", "hz"],
};

/**
 * Joins `size:10 mb`-style token pairs so unit suffixes may contain a single
 * space without making `mb` a stray free-text token.
 */
export function mergeUnitTokens(
  input: string,
  tokens: readonly RawToken[],
  language: FilterLanguage,
): RawToken[] {
  const out: RawToken[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (token === undefined) break;
    let merged = false;
    if (next !== undefined) {
      const { body } = splitLeadingNegation(token.raw);
      const split = splitFieldValue(body);
      if (split !== null) {
        const field = lookupFieldAlias(split.prefix.toLowerCase(), language);
        const units = field === null ? undefined : FIELD_UNIT_TOKENS[field];
        const value = split.value.trim();
        if (
          units !== undefined &&
          !token.quoted &&
          /^\S*[0-9]$/.test(value) &&
          !value.includes(":") &&
          !value.includes("/") &&
          units.includes(next.raw.trim().toLowerCase()) &&
          !next.raw.startsWith('"')
        ) {
          out.push({
            raw: input.slice(token.start, next.end),
            start: token.start,
            end: next.end,
            quoted: false,
          });
          i += 2;
          merged = true;
        }
      }
    }
    if (!merged) {
      out.push(token);
      i++;
    }
  }
  return out;
}

interface NegationSplit {
  readonly negated: boolean;
  readonly body: string;
}

export function splitLeadingNegation(raw: string): NegationSplit {
  if (!raw.startsWith("-")) return { negated: false, body: raw };
  const candidate = raw.slice(1);
  if (
    candidate.startsWith(">") ||
    candidate.startsWith("<") ||
    candidate.startsWith("=")
  ) {
    return { negated: true, body: candidate };
  }
  const colon = candidate.indexOf(":");
  if (colon > 0) {
    const prefix = candidate.slice(0, colon);
    if (/[^\s:]/.test(prefix) && /\p{L}/u.test(prefix)) {
      return { negated: true, body: candidate };
    }
  }
  return { negated: false, body: raw };
}

export function splitFieldValue(
  body: string,
): { prefix: string; value: string } | null {
  const colon = body.indexOf(":");
  if (colon <= 0) return null;
  const prefix = body.slice(0, colon);
  if (/\s/.test(prefix)) return null;
  if (!/\p{L}/u.test(prefix)) return null;
  return { prefix, value: body.slice(colon + 1) };
}
