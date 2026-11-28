/**
 * Plugin config coercion: raw `plugins.entries["llm-ratelimit-guard"].config`
 * (validated against openclaw.plugin.json's JSON Schema at config read time)
 * into a fully-defaulted typed shape. Follows the coerceConfig pattern of
 * security-command-audit: defensive on shape, but the schema already rejects
 * unknown keys, so only types/clamping need care here.
 */

import { compileExtraPatterns, createRateLimitSignalMatcher, type RateLimitSignalMatcher } from "./rate-limit-signal.ts";

export type BackoffMode = "exponential" | "fixed";

export type RateLimitGuardConfig = {
  /**
   * Provider ids (models.providers keys) whose streams this plugin guards.
   * Explicit list = opt-in allowlist; empty/omitted = guard every configured provider.
   */
  providers: string[];
  maxRetries: number;
  /** Retry pacing: exponential backoff (default) or fixed interval. */
  backoffMode: BackoffMode;
  initialDelayMs: number;
  backoffFactor: number;
  /** Fixed retry interval for backoffMode="fixed". */
  fixedDelayMs: number;
  maxDelayMs: number;
  jitter: number;
  totalWaitCapMs: number;
  respectRetryAfterHint: boolean;
  extraPatterns: string[];
  notifyFrontend: boolean;
  /**
   * Transport-layer (SDK) retries per request issued to the guarded provider.
   * Default 0 so the plugin owns the retry pacing: without this the OpenAI SDK
   * silently fast-retries a 429 twice (honoring Retry-After) before the error
   * ever reaches this wrapper, wasting requests against an already-throttled
   * gateway and diluting the configured backoff.
   */
  sdkMaxRetries: number;
};

/** Effective, request-path-facing config: static options + compiled matcher. */
export type EffectiveConfig = RateLimitGuardConfig & {
  signalMatcher: RateLimitSignalMatcher;
};

/**
 * Built-in default rate-limit wordings, merged ahead of any user-supplied
 * `extraPatterns` (never overwritten by them). Case-insensitive literal
 * matching (compiled with the "i" flag): a message matching any one of these
 * — or any user extra — is treated as throttled.
 */
export const DEFAULT_EXTRA_PATTERNS: readonly string[] = [
  "Too Many Requests",
  "API rate limit reached",
  "429 Resource exhausted",
  "RateLimitError",
  "rate_limit_error",
  "429",
  "rate limit error",
  "throttl"
];

export const DEFAULT_CONFIG: RateLimitGuardConfig = {
  providers: [],
  maxRetries: 15,
  backoffMode: "exponential",
  initialDelayMs: 1000,
  backoffFactor: 2,
  fixedDelayMs: 10_000,
  maxDelayMs: 120_000,
  jitter: 0.2,
  totalWaitCapMs: 1_800_000,
  respectRetryAfterHint: true,
  extraPatterns: [...DEFAULT_EXTRA_PATTERNS],
  notifyFrontend: true,
  sdkMaxRetries: 0,
};

export function coerceConfig(raw: unknown): EffectiveConfig {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const initialDelayMs = clampInt(source.initialDelayMs, 1, 3_600_000, DEFAULT_CONFIG.initialDelayMs);
  const fixedDelayMs = clampInt(source.fixedDelayMs, 1, 3_600_000, DEFAULT_CONFIG.fixedDelayMs);
  // The per-wait cap must never sit below the configured starting interval:
  // with the default cap (60s) and a user-configured 1-minute start, every
  // exponential step would be clamped back to 60s and the growth would
  // silently disappear. Lift the cap to the larger of the two intervals.
  const maxDelayMs = Math.max(
    clampInt(source.maxDelayMs, 1, 3_600_000, DEFAULT_CONFIG.maxDelayMs),
    backoffModeOf(source) === "fixed" ? fixedDelayMs : initialDelayMs,
  );
  const cfg: RateLimitGuardConfig = {
    providers: coerceStringArray(source.providers),
    maxRetries: clampInt(source.maxRetries, 0, 60, DEFAULT_CONFIG.maxRetries),
    backoffMode: coerceBackoffMode(source.backoffMode),
    initialDelayMs,
    backoffFactor: clampNumber(source.backoffFactor, 1, 100, DEFAULT_CONFIG.backoffFactor),
    fixedDelayMs,
    maxDelayMs,
    jitter: clampNumber(source.jitter, 0, 1, DEFAULT_CONFIG.jitter),
    totalWaitCapMs: clampInt(source.totalWaitCapMs, 1, 86_400_000, DEFAULT_CONFIG.totalWaitCapMs),
    respectRetryAfterHint: coerceBoolean(source.respectRetryAfterHint, DEFAULT_CONFIG.respectRetryAfterHint),
    extraPatterns: mergeExtraPatterns(coerceStringArray(source.extraPatterns)),
    notifyFrontend: coerceBoolean(source.notifyFrontend, DEFAULT_CONFIG.notifyFrontend),
    sdkMaxRetries: clampInt(source.sdkMaxRetries, 0, 10, DEFAULT_CONFIG.sdkMaxRetries),
  };
  const invalidPatterns: string[] = [];
  const compiled = compileExtraPatterns(cfg.extraPatterns, (src) => invalidPatterns.push(src));
  return {
    ...cfg,
    signalMatcher: createRateLimitSignalMatcher(compiled),
    ...(invalidPatterns.length > 0 ? { invalidPatterns } : {}),
  } as EffectiveConfig;
}

function coerceBackoffMode(value: unknown): BackoffMode {
  return value === "fixed" ? "fixed" : "exponential";
}

/** Mode read without full coercion, for cross-field normalization. */
function backoffModeOf(source: Record<string, unknown>): BackoffMode {
  return coerceBackoffMode(source.backoffMode);
}

function coerceStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

/**
 * Built-in defaults first, user extras appended (deduped; defaults win).
 * User extraPatterns NEVER overwrite the built-in wordings — matching is the
 * union of both, in that order.
 */
function mergeExtraPatterns(userExtras: string[]): string[] {
  return [...new Set([...DEFAULT_EXTRA_PATTERNS, ...userExtras])];
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function coerceBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}
