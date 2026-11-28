import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { coerceConfig, DEFAULT_CONFIG, DEFAULT_EXTRA_PATTERNS } from "../src/config.ts";

describe("coerceConfig", () => {
  it("lifts maxDelayMs to the exponential start when the user configures a long first wait", () => {
    // User wants to start at 1 minute; the default 60s cap would clamp every
    // later exponential step back down to 60s and silently kill the growth.
    const cfg = coerceConfig({ providers: ["maas"], initialDelayMs: 60_000 });
    assert.equal(cfg.initialDelayMs, 60_000);
    assert.ok(cfg.maxDelayMs >= 60_000, `cap lifted (got ${cfg.maxDelayMs})`);
  });

  it("lifts maxDelayMs to fixedDelayMs in fixed mode", () => {
    const cfg = coerceConfig({ backoffMode: "fixed", fixedDelayMs: 90_000, maxDelayMs: 60_000 });
    assert.equal(cfg.maxDelayMs, 90_000, "fixed interval must not be clamped by a smaller cap");
  });

  it("keeps an explicitly larger maxDelayMs untouched", () => {
    const cfg = coerceConfig({ initialDelayMs: 5_000, maxDelayMs: 120_000 });
    assert.equal(cfg.maxDelayMs, 120_000);
  });

  it("accepts sub-100ms intervals (fast e2e testing)", () => {
    const cfg = coerceConfig({ initialDelayMs: 5, fixedDelayMs: 5 });
    assert.equal(cfg.initialDelayMs, 5);
    assert.equal(cfg.fixedDelayMs, 5);
  });

  it("falls back to defaults for absent or absurd values", () => {
    const cfg = coerceConfig({});
    assert.deepEqual(cfg.providers, []);
    assert.equal(cfg.maxRetries, DEFAULT_CONFIG.maxRetries);
    assert.equal(cfg.backoffMode, "exponential");
    assert.equal(cfg.notifyFrontend, true);
    assert.equal(cfg.sdkMaxRetries, 0);

    const clamped = coerceConfig({ maxRetries: 999, jitter: 5 });
    assert.equal(clamped.maxRetries, 60, "maxRetries clamped to schema ceiling");
    assert.equal(clamped.jitter, 1, "jitter clamped to [0,1]");
  });

  it("defaults extraPatterns to the built-in wordings", () => {
    const cfg = coerceConfig({});
    assert.deepEqual(cfg.extraPatterns, [...DEFAULT_EXTRA_PATTERNS]);
  });

  it("appends user extraPatterns after the built-in defaults, deduped", () => {
    const cfg = coerceConfig({ extraPatterns: ["custom wording", "Too Many Requests"] });
    assert.deepEqual(cfg.extraPatterns, [...DEFAULT_EXTRA_PATTERNS, "custom wording"]);
  });

  it("drops invalid extraPatterns instead of failing", () => {
    const cfg = coerceConfig({ extraPatterns: ["rate limited", "[invalid("] });
    assert.deepEqual((cfg as { invalidPatterns?: string[] }).invalidPatterns, ["[invalid("]);
    // The valid pattern still compiles into the matcher.
    assert.equal(cfg.signalMatcher.isRateLimit("model says: rate limited"), true);
  });
});
