import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AssistantMessage, AssistantMessageEvent } from "openclaw/plugin-sdk/llm";
import { coerceConfig } from "../src/config.ts";
import type { RateLimitRetryReporter } from "../src/stream-retry.ts";
import { wrapStreamWithRateLimitRetry } from "../src/stream-retry.ts";

// ── Test stream helpers ─────────────────────────────────────────────────────

function assistantError(message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "maas",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: message,
    timestamp: 0,
  } as AssistantMessage;
}

function assistantDone(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "maas",
    model: "test-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  } as AssistantMessage;
}

/** Scripted inner streamFn: each attempt consumes one script (array of events). */
function scriptedStreamFn(scripts: AssistantMessageEvent[][]) {
  let call = 0;
  const seenOptions: Array<Record<string, unknown> | undefined> = [];
  const fn = ((_model: unknown, _ctx: unknown, opts?: unknown) => {
    seenOptions.push(opts as Record<string, unknown> | undefined);
    const events = scripts[Math.min(call, scripts.length - 1)];
    call += 1;
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }) as unknown as import("openclaw/plugin-sdk/agent-core").StreamFn;
  return { fn, calls: () => call, seenOptions: () => seenOptions };
}

async function collect(
  stream: AsyncIterable<AssistantMessageEvent> | Promise<AsyncIterable<AssistantMessageEvent>>,
): Promise<AssistantMessageEvent[]> {
  // Wrapped StreamFn returns a union of stream-or-promise; await normalizes.
  const resolved = await stream;
  const out: AssistantMessageEvent[] = [];
  for await (const ev of resolved) out.push(ev);
  return out;
}

function fastConfig(overrides: Record<string, unknown> = {}) {
  // Tiny delays + zero jitter so assertions on emitted events stay deterministic.
  // Tests script their own `429 …` error wordings; a broad extra pattern keeps
  // them all classified as rate-limited regardless of the built-in defaults.
  return coerceConfig({
    providers: ["maas"],
    maxRetries: 3,
    initialDelayMs: 1,
    backoffFactor: 2,
    maxDelayMs: 10,
    jitter: 0,
    totalWaitCapMs: 1000,
    respectRetryAfterHint: true,
    extraPatterns: [".*429.*"],
    ...overrides,
  });
}

function noopReporter(): RateLimitRetryReporter {
  return {
    onWaiting: () => {},
    onRetry: () => {},
    onRecovered: () => {},
    onExhausted: () => {},
  };
}

const MODEL = { api: "openai-completions", provider: "maas", id: "test-model" } as never;
const CONTEXT = {} as never;

// ── Tests ───────────────────────────────────────────────────────────────────

describe("wrapStreamWithRateLimitRetry", () => {
  it("retries a leading 429 error and forwards the successful replay", async () => {
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 Too Many Requests") },
    ];
    const success: AssistantMessageEvent[] = [
      { type: "start", partial: assistantDone("") },
      {
        type: "text_start",
        contentIndex: 0,
        partial: assistantDone(""),
      } as AssistantMessageEvent,
      { type: "done", reason: "stop", message: assistantDone("hello") },
    ];
    const { fn, calls } = scriptedStreamFn([rateLimited, success]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: noopReporter(),
    });

    const events = await collect(wrapped(MODEL, CONTEXT));
    assert.equal(calls(), 2, "inner streamFn should be called twice");
    // Outer stream must contain exactly one start + one done — no error leaked.
    assert.equal(events.filter((e) => e.type === "start").length, 1);
    assert.equal(events.filter((e) => e.type === "error").length, 0);
    const done = events.find((e) => e.type === "done");
    assert.ok(done, "final done event present");
  });

  it("passes a non-rate-limit error through without retrying", async () => {
    const serverError: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("500 Internal Server Error") },
    ];
    const { fn, calls } = scriptedStreamFn([serverError]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: noopReporter(),
    });

    const events = await collect(wrapped(MODEL, CONTEXT));
    assert.equal(calls(), 1, "no retry for non-rate-limit errors");
    assert.equal(events.filter((e) => e.type === "error").length, 1);
  });

  it("forwards the original 429 error verbatim after retries are exhausted", async () => {
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 rate limit exceeded") },
    ];
    const { fn, calls } = scriptedStreamFn([rateLimited]); // every attempt 429s

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig({ maxRetries: 2 }),
      reporter: noopReporter(),
    });

    const events = await collect(wrapped(MODEL, CONTEXT));
    assert.equal(calls(), 3, "initial call + 2 retries");
    const errorEvents = events.filter((e) => e.type === "error");
    assert.equal(errorEvents.length, 1, "exactly one terminal error");
    const msg = (errorEvents[0] as { error?: { errorMessage?: string } }).error?.errorMessage;
    assert.match(msg ?? "", /429/, "original 429 wording preserved for core failover classification");
  });

  it("does NOT retry a rate-limit error that arrives mid-stream after content", async () => {
    const partialThenError: AssistantMessageEvent[] = [
      { type: "start", partial: assistantDone("") },
      {
        type: "text_start",
        contentIndex: 0,
        partial: assistantDone(""),
      } as AssistantMessageEvent,
      { type: "error", reason: "error", error: assistantError("429 throttled mid-stream") },
    ];
    const { fn, calls } = scriptedStreamFn([partialThenError]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: noopReporter(),
    });

    const events = await collect(wrapped(MODEL, CONTEXT));
    assert.equal(calls(), 1, "mid-stream errors are passed through (started guard)");
    assert.equal(events.filter((e) => e.type === "error").length, 1);
  });

  it("stops retrying once the cumulative wait budget is exceeded", async () => {
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 Too Many Requests") },
    ];
    const { fn, calls } = scriptedStreamFn([rateLimited]);
    // Budget only fits one 5ms wait; the second wait would exceed it.
    const cfg = fastConfig({ initialDelayMs: 5, maxDelayMs: 5, totalWaitCapMs: 8, maxRetries: 10 });

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg,
      reporter: noopReporter(),
    });

    const events = await collect(wrapped(MODEL, CONTEXT));
    assert.equal(calls(), 2, "one retry performed, then budget exhausted");
    assert.equal(events.filter((e) => e.type === "error").length, 1);
  });

  it("respects a Retry-After hint from the error message", async () => {
    const events: string[] = [];
    const rateLimited: AssistantMessageEvent[] = [
      {
        type: "error",
        reason: "error",
        error: assistantError("429 limited, retry-after-ms: 3"),
      },
    ];
    const success: AssistantMessageEvent[] = [
      { type: "done", reason: "stop", message: assistantDone("ok") },
    ];
    const { fn } = scriptedStreamFn([rateLimited, success]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig({ initialDelayMs: 60_000 }), // exponential would be 60s; hint says 3ms
      reporter: {
        onWaiting: (info) => events.push(`waiting:${info.waitMs}`),
        onRetry: () => {},
        onRecovered: () => {},
        onExhausted: () => {},
      },
    });

    await collect(wrapped(MODEL, CONTEXT));
    assert.equal(events[0], "waiting:3", "Retry-After hint overrides exponential backoff");
  });

  it("fixed backoffMode waits a constant interval regardless of attempt count", async () => {
    // jitter=0 gives a strictly fixed interval (design §2.4.1).
    const waits: number[] = [];
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 rate limited") },
    ];
    const success: AssistantMessageEvent[] = [
      { type: "done", reason: "stop", message: assistantDone("ok") },
    ];
    const { fn, calls } = scriptedStreamFn([rateLimited, rateLimited, success]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig({
        backoffMode: "fixed",
        fixedDelayMs: 4,
        initialDelayMs: 1, // exponential would stay tiny; fixed must ignore it
        backoffFactor: 2,
        jitter: 0,
        maxDelayMs: 10,
      }),
      reporter: {
        onWaiting: (info) => waits.push(info.waitMs),
        onRetry: () => {},
        onRecovered: () => {},
        onExhausted: () => {},
      },
    });

    const events = await collect(wrapped(MODEL, CONTEXT));
    assert.equal(calls(), 3, "two 429s then success");
    assert.deepEqual(waits, [4, 4], "fixed mode: both waits equal fixedDelayMs, no growth");
    assert.equal(events.filter((e) => e.type === "error").length, 0);
  });

  it("fixed backoffMode still honors maxDelayMs and Retry-After priority", async () => {
    const waits: number[] = [];
    const withHint: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 retry-after-ms: 3") },
    ];
    const success: AssistantMessageEvent[] = [
      { type: "done", reason: "stop", message: assistantDone("ok") },
    ];
    const { fn } = scriptedStreamFn([withHint, success]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig({
        backoffMode: "fixed",
        fixedDelayMs: 90, // exceeds maxDelayMs(10) but hint(3ms) takes priority
        maxDelayMs: 10,
        jitter: 0,
      }),
      reporter: {
        onWaiting: (info) => waits.push(info.waitMs),
        onRetry: () => {},
        onRecovered: () => {},
        onExhausted: () => {},
      },
    });

    await collect(wrapped(MODEL, CONTEXT));
    assert.equal(waits[0], 3, "Retry-After hint wins over fixed delay");
  });

  it("reports waiting/retry/recovered phases to the reporter", async () => {
    const phases: string[] = [];
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429") },
    ];
    const success: AssistantMessageEvent[] = [
      { type: "done", reason: "stop", message: assistantDone("ok") },
    ];
    const { fn } = scriptedStreamFn([rateLimited, success]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: {
        onWaiting: (info) => phases.push(`waiting:${info.attempt}`),
        onRetry: (attempt) => phases.push(`retrying:${attempt}`),
        onRecovered: () => phases.push("recovered"),
        onExhausted: () => phases.push("exhausted"),
      },
    });

    await collect(wrapped(MODEL, CONTEXT));
    assert.deepEqual(phases, ["waiting:1", "retrying:1", "recovered"]);
  });

  it("reports exhausted when retries run out", async () => {
    const phases: string[] = [];
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 quota exceeded") },
    ];
    const { fn } = scriptedStreamFn([rateLimited]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig({ maxRetries: 1 }),
      reporter: {
        onWaiting: () => phases.push("waiting"),
        onRetry: () => phases.push("retrying"),
        onRecovered: () => phases.push("recovered"),
        onExhausted: (info) => phases.push(`exhausted:${info.attempts}`),
      },
    });

    await collect(wrapped(MODEL, CONTEXT));
    assert.ok(phases.includes("exhausted:1"), `phases: ${phases.join(",")}`);
  });

  it("carries the raw gateway error text to waiting and exhausted reports", async () => {
    const reasons: Array<[string, string | undefined]> = [];
    const rateLimited: AssistantMessageEvent[] = [
      {
        type: "error",
        reason: "error",
        error: assistantError("429 Too Many Requests: requests per minute exceeded"),
      },
    ];
    const { fn } = scriptedStreamFn([rateLimited]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig({ maxRetries: 0 }),
      reporter: {
        onWaiting: (info) => reasons.push(["waiting", info.reason]),
        onRetry: () => {},
        onRecovered: () => {},
        onExhausted: (info) => reasons.push(["exhausted", info.reason]),
      },
    });

    await collect(wrapped(MODEL, CONTEXT));
    // maxRetries=0: the error exhausts immediately, so only the exhausted
    // report fires (with the raw text); a retried scenario adds waiting.
    assert.deepEqual(reasons, [
      ["exhausted", "429 Too Many Requests: requests per minute exceeded"],
    ]);
  });

  it("waiting reports include the gateway error text before the backoff sleep", async () => {
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 rate limited by quota") },
    ];
    const success: AssistantMessageEvent[] = [
      { type: "done", reason: "stop", message: assistantDone("ok") },
    ];
    const { fn } = scriptedStreamFn([rateLimited, success]);
    let waitingReason: string | undefined;

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig({ maxRetries: 2 }),
      reporter: {
        onWaiting: (info) => (waitingReason = info.reason),
        onRetry: () => {},
        onRecovered: () => {},
        onExhausted: () => {},
      },
    });

    await collect(wrapped(MODEL, CONTEXT));
    assert.equal(waitingReason, "429 rate limited by quota");
  });

  it("routes notifier reports to the per-request options.sessionId", async () => {
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 Too Many Requests") },
    ];
    const success: AssistantMessageEvent[] = [
      { type: "done", reason: "stop", message: assistantDone("ok") },
    ];
    const { fn } = scriptedStreamFn([rateLimited, success]);
    const seen: Array<[string, string | undefined]> = [];

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: {
        onWaiting: (info) => seen.push(["waiting", info.sessionId]),
        onRetry: (attempt, sessionId) => seen.push([`retry:${attempt}`, sessionId]),
        onRecovered: (info) => seen.push(["recovered", info.sessionId]),
        onExhausted: (info) => seen.push(["exhausted", info.sessionId]),
      },
    });

    await collect(wrapped(MODEL, CONTEXT, { sessionId: "agent:main:session:s9" } as never));
    assert.deepEqual(seen, [
      ["waiting", "agent:main:session:s9"],
      ["retry:1", "agent:main:session:s9"],
      ["recovered", "agent:main:session:s9"],
    ], "every report carries the owning request's session, not a global latest value");
  });

  it("notifies exhausted (attempts=0) when a rate limit hits mid-stream after content", async () => {
    const partialThenError: AssistantMessageEvent[] = [
      { type: "start", partial: assistantDone("") },
      {
        type: "text_start",
        contentIndex: 0,
        partial: assistantDone(""),
      } as AssistantMessageEvent,
      { type: "error", reason: "error", error: assistantError("429 throttled mid-stream") },
    ];
    const { fn, calls } = scriptedStreamFn([partialThenError]);
    const exhausted: Array<{ attempts: number; reason?: string; sessionId?: string }> = [];

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: {
        onWaiting: () => {},
        onRetry: () => {},
        onRecovered: () => {},
        onExhausted: (info) => exhausted.push({ attempts: info.attempts, reason: info.reason, sessionId: info.sessionId }),
      },
    });

    const events = await collect(wrapped(MODEL, CONTEXT, { sessionId: "s-mid" } as never));
    assert.equal(calls(), 1, "mid-stream rate limit is never retried (started guard)");
    assert.equal(events.filter((e) => e.type === "error").length, 1, "error still passes through");
    assert.deepEqual(
      exhausted,
      [{ attempts: 0, reason: "429 throttled mid-stream", sessionId: "s-mid" }],
      "frontend is told it was throttling with attempts=0, not left with a bare RUN_ERROR",
    );
  });

  it("surfaces the cached rate-limit error when the inner stream ends without a terminal event", async () => {
    // First attempt: 429 error event (swallowed, will retry). Second attempt:
    // an empty stream — nothing arrives at all (transport quirk branch).
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 Too Many Requests") },
    ];
    const { fn } = scriptedStreamFn([rateLimited, []]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: noopReporter(),
    });

    const events = await collect(wrapped(MODEL, CONTEXT));
    // Quirk branch pushes the cached 429 (content never reached the outer
    // stream this attempt, so no duplication risk) instead of ending silently.
    const errorEvents = events.filter((e) => e.type === "error");
    assert.equal(errorEvents.length, 1, "cached rate-limit error surfaced");
    const msg = (errorEvents[0] as { error?: { errorMessage?: string } }).error?.errorMessage;
    assert.match(msg ?? "", /429/);
  });

  it("ends cleanly when the inner stream ends without a terminal event and no cached error", async () => {
    const quirkStream: AssistantMessageEvent[] = [
      { type: "start", partial: assistantDone("") },
    ];
    const { fn } = scriptedStreamFn([quirkStream]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: noopReporter(),
    });

    const events = await collect(wrapped(MODEL, CONTEXT));
    assert.equal(events.filter((e) => e.type === "error").length, 0, "no fabricated error");
  });

  it("aborts the wait when the caller's signal fires, forwarding the error", async () => {
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 rate limited") },
    ];
    const { fn } = scriptedStreamFn([rateLimited]);

    const controller = new AbortController();
    const cfg = fastConfig({ initialDelayMs: 60_000, maxDelayMs: 60_000 });

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg,
      reporter: noopReporter(),
    });

    const collecting = collect(wrapped(MODEL, CONTEXT, { signal: controller.signal } as never));
    setTimeout(() => controller.abort(), 5);

    const events = await collecting;
    const errorEvents = events.filter((e) => e.type === "error");
    assert.equal(errorEvents.length, 1, "aborted wait forwards the original rate-limit error");
  });

  it("takes over retry pacing: every inner request is issued with sdkMaxRetries=0", async () => {
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 Too Many Requests") },
    ];
    const success: AssistantMessageEvent[] = [
      { type: "done", reason: "stop", message: assistantDone("ok") },
    ];
    const { fn, seenOptions } = scriptedStreamFn([rateLimited, success]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig(),
      reporter: noopReporter(),
    });

    await collect(wrapped(MODEL, CONTEXT, { signal: new AbortController().signal, timeoutMs: 1234 } as never));

    assert.equal(seenOptions().length, 2);
    for (const opts of seenOptions()) {
      assert.equal(opts?.maxRetries, 0, "SDK transport retries suppressed on every attempt");
      assert.equal(opts?.timeoutMs, 1234, "other stream options pass through untouched");
      assert.ok(opts?.signal, "abort signal passes through untouched");
    }
  });

  it("honors a configured sdkMaxRetries instead of hard-coding 0", async () => {
    const rateLimited: AssistantMessageEvent[] = [
      { type: "error", reason: "error", error: assistantError("429 Too Many Requests") },
    ];
    const { fn, seenOptions } = scriptedStreamFn([rateLimited]);

    const wrapped = wrapStreamWithRateLimitRetry({
      inner: fn,
      provider: "maas",
      modelId: "test-model",
      cfg: fastConfig({ sdkMaxRetries: 2 }),
      reporter: noopReporter(),
    });

    await collect(wrapped(MODEL, CONTEXT));
    assert.equal(seenOptions()[0]?.maxRetries, 2, "explicit sdkMaxRetries reaches the inner request");
  });
});
