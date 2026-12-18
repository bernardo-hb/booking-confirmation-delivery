/**
 * Exponential backoff with equal jitter.
 * base = min(maxMs, baseMs * 2^(attempt-1)); delay = base/2 + rand(0, base/2).
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1);
  const exponential = Math.min(maxMs, baseMs * 2 ** exponent);
  const half = exponential / 2;
  return Math.floor(half + random() * half);
}
