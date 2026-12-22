export function maxEditDistance(length: number): number {
  return length <= 3 ? 1 : 2;
}

/** Levenshtein edit distance (insert/delete/substitute), optional cutoff. */
export function levenshtein(a: string, b: string, cutoff = Infinity): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  if (Math.abs(a.length - b.length) > cutoff) return cutoff + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  let current = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(
        (current[j - 1] ?? 0) + 1,
        (previous[j] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
      current[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > cutoff) return cutoff + 1;
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[b.length] ?? cutoff + 1;
}

export interface DidYouMeanCandidate<T> {
  readonly value: T;
  readonly label: string;
  readonly order: number;
}

export interface DidYouMeanMatch<T> {
  readonly value: T;
  readonly label: string;
  readonly distance: number;
  readonly order: number;
}

export function didYouMean<T>(
  input: string,
  candidates: readonly DidYouMeanCandidate<T>[],
  maxDistance = maxEditDistance(input.length),
): DidYouMeanMatch<T>[] {
  const needle = input.toLowerCase();
  const matches: DidYouMeanMatch<T>[] = [];
  for (const candidate of candidates) {
    const label = candidate.label.toLowerCase();
    const distance = levenshtein(needle, label, maxDistance);
    if (distance <= maxDistance) {
      matches.push({
        value: candidate.value,
        label: candidate.label,
        distance,
        order: candidate.order,
      });
    }
  }
  matches.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.order - b.order;
  });
  return matches;
}
