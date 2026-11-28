/**
 * Rate-limit signal detection on provider error messages.
 *
 * Deliberately agnostic about *why* the gateway throttled (requests per minute,
 * tokens per minute/day, quota buckets, concurrency caps): any configured
 * throttling wording counts, so the same guard works across different LLM
 * gateway vendors.
 */

/**
 * Matching is the union of two layers, OR together (any hit classifies as
 * rate-limited):
 * 1. DEFAULT_EXTRA_PATTERNS (config.ts) — built-in common gateway rate-limit
 *    wordings, zero config. Deliberately exact-worded: broad terms ("quota",
 *    "throttled", "RPM/TPM", concurrency caps…) also appear in non-throttling
 *    errors, so matching them by default risks misclassifying (and pointlessly
 *    retrying) real failures.
 * 2. User `extraPatterns` — appended AFTER the defaults via config (never
 *    overwriting them): gateway-private wording OR the broader throttling
 *    families ("rate.?limit", "quota", "throttl", "\\bRPM\\b", …) when a
 *    deployment wants them.
 */

/** Compiled user-supplied patterns; invalid ones are dropped (logged upstream). */
export function compileExtraPatterns(
  sources: readonly string[],
  onInvalid?: (source: string, error: unknown) => void,
): RegExp[] {
  const compiled: RegExp[] = [];
  for (const source of sources) {
    if (typeof source !== "string" || !source.trim()) continue;
    try {
      compiled.push(new RegExp(source, "i"));
    } catch (error) {
      onInvalid?.(source, error);
    }
  }
  return compiled;
}

export type RateLimitSignalMatcher = {
  /** True when the error message carries a recognizable throttling signal. */
  isRateLimit(message: string | undefined | null): boolean;
};

export function createRateLimitSignalMatcher(
  extraPatterns: readonly RegExp[] = [],
): RateLimitSignalMatcher {
  const patterns = [...extraPatterns];
  return {
    isRateLimit(message) {
      if (!message || typeof message !== "string") return false;
      return patterns.some((pattern) => pattern.test(message));
    },
  };
}

/**
 * Extract a server-provided wait hint, in milliseconds.
 * Understands the shapes seen in the wild:
 *   "429 ... retry after 30s" / "please retry after 1.5 seconds"
 *   "Retry-After: 30" / "retry-after-ms: 500"
 *   "try again in 2000ms"
 */
export function extractRetryAfterMs(message: string | undefined | null): number | undefined {
  if (!message || typeof message !== "string") return undefined;

  const msMatch = message.match(/retry-after-ms[^0-9]*(\d+)/i);
  if (msMatch) return clampWaitHint(Number(msMatch[1]));

  const headerMatch = message.match(/retry-after[^0-9]*(\d+(?:\.\d+)?)/i);
  if (headerMatch) return clampWaitHint(Number(headerMatch[1]) * 1000);

  const retryAfterUnit = message.match(/retry after\s+(\d+(?:\.\d+)?)\s*(ms|s(?:ec|econds?)?|m(?:in|inutes?)?|h(?:r|ours?)?)?/i);
  if (retryAfterUnit) {
    return clampWaitHint(Number(retryAfterUnit[1]) * unitMultiplier(retryAfterUnit[2]));
  }

  const tryAgain = message.match(/try again in\s+(\d+(?:\.\d+)?)\s*(ms|s(?:ec|econds?)?|m(?:in|inutes?)?|h(?:r|ours?)?)?/i);
  if (tryAgain) {
    return clampWaitHint(Number(tryAgain[1]) * unitMultiplier(tryAgain[2]));
  }

  return undefined;
}

function unitMultiplier(unit: string | undefined): number {
  if (!unit) return 1000; // bare number defaults to seconds
  const lower = unit.toLowerCase();
  if (lower === "ms") return 1;
  if (lower.startsWith("s")) return 1000;
  if (lower.startsWith("m")) return 60_000;
  if (lower.startsWith("h")) return 3_600_000;
  return 1000;
}

/** Clamp absurd hints (0, negative, or > 1h) away — treat them as absent. */
function clampWaitHint(ms: number): number | undefined {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 3_600_000) return undefined;
  return Math.round(ms);
}
