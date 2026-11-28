import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compileExtraPatterns, createRateLimitSignalMatcher, extractRetryAfterMs } from "../src/rate-limit-signal.ts";
import { DEFAULT_EXTRA_PATTERNS } from "../src/config.ts";

// Default matching set = the built-in wordings alone. (The config layer
// appends user extras on top; rate-limit-signal only sees the compiled set.)
const matcher = createRateLimitSignalMatcher(compileExtraPatterns([...DEFAULT_EXTRA_PATTERNS]));

describe("isRateLimit default patterns", () => {
  it("matches each built-in default wording (case-insensitive)", () => {
    assert.equal(matcher.isRateLimit("Too Many Requests"), true);
    assert.equal(matcher.isRateLimit("too many requests"), true);
    assert.equal(matcher.isRateLimit("TOO MANY REQUESTS"), true);
    assert.equal(matcher.isRateLimit("429 Too Many Requests"), true); // wording matches as a substring
    assert.equal(matcher.isRateLimit("API rate limit reached"), true);
    assert.equal(matcher.isRateLimit("api rate limit reached"), true);
    assert.equal(matcher.isRateLimit("API RATE LIMIT REACHED"), true);
    assert.equal(matcher.isRateLimit("429 Resource exhausted"), true);
    assert.equal(matcher.isRateLimit("429 resource EXHAUSTED"), true);
    assert.equal(matcher.isRateLimit("RateLimitError"), true);
    assert.equal(matcher.isRateLimit("ratelimiterror"), true);
    assert.equal(matcher.isRateLimit("rate_limit_error"), true);
    assert.equal(matcher.isRateLimit("RATE_LIMIT_ERROR"), true);
  });

  it("matches the broad status-code and throttling defaults", () => {
    // These two defaults are intentionally broad: the bare status code and the
    // "throttl" stem. They catch upstream errors that word throttling
    // differently (or not at all) but must not be narrowed here.
    assert.equal(matcher.isRateLimit("429"), true); // bare status code
    assert.equal(matcher.isRateLimit("Request failed with status code 429"), true);
    assert.equal(matcher.isRateLimit("The request was throttled"), true);
  });

  it("does NOT match wording outside the built-in patterns", () => {
    // Quota/per-minute wording is not built in; deployments that need it add
    // it through extraPatterns (see the broad-family test below).
    assert.equal(matcher.isRateLimit("please slow down"), false);
    assert.equal(matcher.isRateLimit("Rate limit reached for requests"), false);
    assert.equal(matcher.isRateLimit("You exceeded your current quota"), false);
    assert.equal(matcher.isRateLimit("Requests per minute limit exceeded"), false);
    assert.equal(matcher.isRateLimit("Tokens per day quota exhausted"), false);
    assert.equal(matcher.isRateLimit("TPM limit hit"), false);
    assert.equal(matcher.isRateLimit("RPM reached"), false);
    assert.equal(matcher.isRateLimit("concurrent limit reached"), false);
  });

  it("does not match unrelated errors", () => {
    assert.equal(matcher.isRateLimit("500 Internal Server Error"), false);
    assert.equal(matcher.isRateLimit("Connection refused"), false);
    assert.equal(matcher.isRateLimit("model not found: foo"), false);
    assert.equal(matcher.isRateLimit(""), false);
    assert.equal(matcher.isRateLimit(undefined), false);
    assert.equal(matcher.isRateLimit(null), false);
  });

  it("appends user-supplied patterns (defaults merged upstream in coerceConfig)", () => {
    const invalid: string[] = [];
    // The matcher receives only the compiled set; merging built-ins + user
    // extras happens in coerceConfig, covered by config.test.ts.
    const custom = createRateLimitSignalMatcher(
      compileExtraPatterns(["balance is insufficient", "(bad regex"], (src) => invalid.push(src)),
    );
    assert.equal(custom.isRateLimit("Error: balance is insufficient for this account"), true);
    assert.equal(custom.isRateLimit("some other error"), false);
    assert.equal(invalid.length, 1, "invalid pattern should be reported and dropped");
  });

  it("restores the broad families via multiple extraPatterns (JSON array config)", () => {
    // The exact config a deployment uses when its gateway words throttling
    // without a literal 429 — several patterns, one array.
    const broad = createRateLimitSignalMatcher(
      compileExtraPatterns([
        "rate.?limit",
        "requests? per (minute|hour|day|second)",
        "quota",
        "throttl",
        "tokens? per (minute|hour|day)",
        "\\bRPM\\b",
        "\\bTPM\\b",
        "concurren(?:t|cy) limit",
      ]),
    );
    assert.equal(broad.isRateLimit("Rate limit reached for requests"), true);
    assert.equal(broad.isRateLimit("You exceeded your current quota"), true);
    assert.equal(broad.isRateLimit("The request was throttled"), true);
    assert.equal(broad.isRateLimit("RPM reached"), true);
    assert.equal(broad.isRateLimit("concurrent limit reached"), true);
    assert.equal(broad.isRateLimit("500 Internal Server Error"), false, "non-throttling still passes through");
  });
});

describe("extractRetryAfterMs", () => {
  it("extracts retry-after header style seconds", () => {
    assert.equal(extractRetryAfterMs("429: Retry-After: 30"), 30_000);
  });

  it("extracts retry-after-ms header style", () => {
    assert.equal(extractRetryAfterMs("rate limited, retry-after-ms: 500"), 500);
  });

  it("extracts 'retry after Ns' phrasing", () => {
    assert.equal(extractRetryAfterMs("please retry after 30s"), 30_000);
    assert.equal(extractRetryAfterMs("retry after 1.5 seconds"), 1500);
  });

  it("extracts 'try again in N' phrasing with units", () => {
    assert.equal(extractRetryAfterMs("try again in 2000ms"), 2000);
    assert.equal(extractRetryAfterMs("try again in 2 minutes"), 120_000);
  });

  it("treats bare numbers as seconds", () => {
    assert.equal(extractRetryAfterMs("retry after 45"), 45_000);
  });

  it("ignores absent or absurd hints", () => {
    assert.equal(extractRetryAfterMs("429 too many requests"), undefined);
    assert.equal(extractRetryAfterMs(undefined), undefined);
    assert.equal(extractRetryAfterMs("retry after 0s"), undefined);
    assert.equal(extractRetryAfterMs("retry after 999999s"), undefined);
  });
});
