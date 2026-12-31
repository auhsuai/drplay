// Canonical opaque IDs minted by the Rust source registry: prefix + '_' + 24
// lowercase hex chars. Anything else carrying a known prefix is a legacy
// fallback id (for example the v23 migration FNV 16-hex fallback) and must
// never be sent to Rust playback/lookup commands.
const CANONICAL_SUFFIX = /^[0-9a-f]{24}$/;

export function isCanonicalOpaqueId(id: string, prefix: string): boolean {
  const marker = `${prefix}_`;
  if (!id.startsWith(marker)) return false;
  return CANONICAL_SUFFIX.test(id.slice(marker.length));
}

export function isLegacyFallbackId(id: string): boolean {
  if (!/^(vs1|vs2|vs3|ve1|ve3)_/.test(id)) return false;
  const prefix = id.slice(0, id.indexOf("_"));
  return !isCanonicalOpaqueId(id, prefix);
}

export function isCanonicalStpShowId(id: string): boolean {
  return isCanonicalOpaqueId(id, "vs2");
}

export function isCanonicalSource3ShowId(id: string): boolean {
  return isCanonicalOpaqueId(id, "vs3");
}

export function isCanonicalSource3EpisodeId(id: string): boolean {
  return isCanonicalOpaqueId(id, "ve3");
}
