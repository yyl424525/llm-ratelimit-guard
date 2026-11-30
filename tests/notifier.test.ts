import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createFrontendNotifier,
  formatRateLimitMarker,
  RATELIMIT_EVENT_STREAM,
  sanitizeReason,
  type RateLimitRetryEventPayload,
} from "../src/notifier.ts";

/** Frontend extraction contract: non-greedy JSON capture up to the envelope. */
const MARKER_RE = /\[\[LLM_RATELIMIT (\{.*?\})\]\]/;

type EmittedEvent = {
  runId: string;
  stream: string;
  sessionKey?: string;
  data: Record<string, unknown>;
};

function createMockApi(opts: { emitThrows?: boolean; newStyleApi?: boolean } = {}) {
  const events: EmittedEvent[] = [];
  const logs: string[] = [];
  const emitAgentEvent = (event: EmittedEvent) => {
    if (opts.emitThrows) throw new Error("bus unavailable");
    events.push(event);
    return { emitted: true as const };
  };
  const api = {
    // Deprecated top-level surface: only present when the new-style
    // agent.events API is absent (older hosts).
    ...(opts.newStyleApi ? {} : { emitAgentEvent }),
    ...(opts.newStyleApi ? { agent: { events: { emitAgentEvent } } } : {}),
    logger: {
      info: (line: string) => logs.push(line),
      debug: (line: string) => logs.push(line),
    },
    // SessionKey reverse-lookup support (resolveSessionKeyForSessionId): the
    // store maps each expected sessionKey to an entry carrying the same id as
    // its sessionId, so per-request routing assertions hold.
    runtime: {
      config: {
        current: () => ({
          session: { store: "s" },
          agents: { list: [{ id: "main" }] },
        }),
      },
      agent: {
        session: {
          resolveStorePath: () => "session-store",
          listSessionEntries: () => [
            { sessionKey: "agent:main:session:s1", entry: { sessionId: "agent:main:session:s1" } },
            { sessionKey: "s2", entry: { sessionId: "s2" } },
            { sessionKey: "s3", entry: { sessionId: "s3" } },
            { sessionKey: "s4", entry: { sessionId: "s4" } },
            { sessionKey: "s5", entry: { sessionId: "s5" } },
          ],
        },
      },
    },
  };
  // The notifier prefers the SDK core emitter (unconditionally available in
  // this runtime), so the api.* mocks above are never reached by real logic.
  // Inject this as createFrontendNotifier's emitterOverride to capture what
  // would be emitted through the real path.
  const emitterOverride = (event: {
    runId: string;
    stream: string;
    sessionKey?: string;
    data: unknown;
  }) => {
    if (opts.emitThrows) throw new Error("bus unavailable");
    events.push(event as EmittedEvent);
    return { emitted: true as const };
  };
  return { api, events, logs, emitterOverride };
}

const BASE: RateLimitRetryEventPayload = {
  phase: "waiting",
  provider: "maas",
  model: "qwen",
};

describe("formatRateLimitMarker", () => {
  it("produces a single-line dual-read marker parseable by the frontend regex", () => {
    const marker = formatRateLimitMarker({
      ...BASE,
      attempt: 2,
      maxRetries: 15,
      waitMs: 4000,
      totalWaited: 6000,
    });

    assert.ok(!marker.includes("\n"), "marker stays on one line");
    const match = MARKER_RE.exec(marker);
    assert.ok(match, `marker matches frontend regex: ${marker}`);
    const payload = JSON.parse(match[1]!);

    assert.equal(payload.phase, "waiting");
    assert.equal(payload.provider, "maas");
    assert.equal(payload.model, "qwen");
    assert.equal(payload.attempt, 2);
    assert.equal(payload.maxRetries, 15);
    assert.equal(payload.waitMs, 4000);
    assert.equal(payload.totalWaitedMs, 6000);
    assert.equal(typeof payload.ts, "number");
  });

  it("keeps the embedded JSON flat so non-greedy capture is unambiguous", () => {
    const marker = formatRateLimitMarker({
      ...BASE,
      phase: "exhausted",
      attempts: 3,
      totalWaited: 4000,
    });
    const match = MARKER_RE.exec(marker);
    assert.ok(match);
    const payload = JSON.parse(match[1]!);
    // Flat contract: every value is a scalar.
    for (const value of Object.values(payload)) {
      assert.ok(
        typeof value === "string" || typeof value === "number" || typeof value === "boolean",
        `flat scalar field: ${String(value)}`,
      );
    }
    assert.equal(payload.attempts, 3);
    assert.equal(payload.retryable, true, "exhausted marks the failure as recoverable");
  });

  it("appends human-readable copy so non-parsing frontends degrade gracefully", () => {
    const cases: Array<[RateLimitRetryEventPayload, RegExp]> = [
      [{ ...BASE, phase: "waiting", attempt: 1, maxRetries: 15, waitMs: 2000 }, /task continues/i],
      [{ ...BASE, phase: "retrying", attempt: 1 }, /retry attempt 1 started/i],
      [{ ...BASE, phase: "recovered", attempt: 1, totalWaited: 2000 }, /recovered/i],
      [{ ...BASE, phase: "exhausted", attempts: 3, totalWaited: 4000 }, /after 3 retries/i],
      // attempts=0 = mid-stream rate limit (no retry, pass-through).
      [{ ...BASE, phase: "exhausted", attempts: 0, totalWaited: 0 }, /mid-stream/i],
    ];
    for (const [payload, human] of cases) {
      const marker = formatRateLimitMarker(payload);
      assert.match(marker.slice(marker.indexOf("]] ") + 3), human, `human copy for ${payload.phase}`);
    }
  });

  it("embeds the raw gateway error as reason, sanitized for the marker envelope", () => {
    const marker = formatRateLimitMarker({
      ...BASE,
      phase: "waiting",
      attempt: 1,
      maxRetries: 3,
      reason: '429 Too Many Requests: {"error":{"message":"rpm exceeded"}}',
    });
    const payload = JSON.parse(MARKER_RE.exec(marker)![1]!);
    // Only `}` is neutralized (full-width ｝): it alone can form the `}]]`
    // sequence that would end the frontend's non-greedy extraction early.
    assert.equal(
      payload.reason,
      '429 Too Many Requests: {"error":{"message":"rpm exceeded"｝｝',
    );
    // Sanitized reason keeps the extraction regex unambiguous end-to-end.
    assert.ok(MARKER_RE.test(marker), "marker with braced reason still parses");
  });

  it("omits reason entirely when the producer did not provide one", () => {
    const marker = formatRateLimitMarker({ ...BASE, phase: "retrying", attempt: 1 });
    const payload = JSON.parse(MARKER_RE.exec(marker)![1]!);
    assert.ok(!("reason" in payload), "no reason key when absent");
  });
});

describe("sanitizeReason", () => {
  it("collapses newlines/tabs so the marker stays single-line", () => {
    assert.equal(sanitizeReason("line1\nline2\r\nline3\ttabbed"), "line1 line2 line3 tabbed");
  });

  it("neutralizes ASCII braces so `}]]` can never end the envelope early", () => {
    assert.equal(sanitizeReason("bad }]] tail"), "bad ｝]] tail");
  });

  it("caps length at 200 chars plus an ellipsis", () => {
    const capped = sanitizeReason("x".repeat(500));
    assert.equal(capped.length, 201);
    assert.ok(capped.endsWith("…"));
  });
});

describe("createFrontendNotifier", () => {
  it("emits the marker on the assistant stream routed by payload.sessionId", () => {
    const { api, events, emitterOverride } = createMockApi();
    const notifier = createFrontendNotifier(api as never, { enabled: () => true }, emitterOverride);

    notifier.emit({
      ...BASE,
      attempt: 1,
      maxRetries: 3,
      waitMs: 500,
      totalWaited: 500,
      sessionId: "agent:main:session:s1",
    });

    const assistantEvents = events.filter((e) => e.stream === "assistant");
    assert.equal(assistantEvents.length, 1, "exactly one assistant marker event");
    const ev = assistantEvents[0]!;
    assert.equal(ev.sessionKey, "agent:main:session:s1", "routed by the per-request session");
    assert.equal(ev.runId, "agent:main:session:s1");
    // Chat channel plugins read data.delta.
    const delta = ev.data.delta as string;
    assert.equal(ev.data.text, delta, "text mirrors delta for cumulative consumers");
    assert.match(delta, MARKER_RE);
  });

  it("also emits the structured plugin-scoped event (secondary carrier)", () => {
    const { api, events, emitterOverride } = createMockApi();
    const notifier = createFrontendNotifier(api as never, { enabled: () => true }, emitterOverride);

    notifier.emit({
      ...BASE,
      phase: "recovered",
      attempt: 2,
      totalWaited: 1200,
      sessionId: "s2",
    });

    const structured = events.filter((e) => e.stream === RATELIMIT_EVENT_STREAM);
    assert.equal(structured.length, 1);
    assert.equal(structured[0]!.data.phase, "recovered");
    assert.equal(structured[0]!.data.attempt, 2);
    assert.equal(structured[0]!.data.totalWaited, 1200);
    assert.equal(structured[0]!.data.sessionId, "s2");
    assert.equal(structured[0]!.sessionKey, "s2");
  });

  it("emits both carriers through the injected emitter (new-style host)", () => {
    const { api, events, emitterOverride } = createMockApi({ newStyleApi: true });
    // Mock exposes ONLY the new surface; emission must still work.
    const notifier = createFrontendNotifier(api as never, { enabled: () => true }, emitterOverride);
    notifier.emit({ ...BASE, sessionId: "s3" });
    assert.equal(events.length, 2, "both carriers emitted via the new API");
  });

  it("emits both carriers through the injected emitter (legacy host)", () => {
    const { api, events, emitterOverride } = createMockApi();
    const notifier = createFrontendNotifier(api as never, { enabled: () => true }, emitterOverride);
    notifier.emit({ ...BASE, sessionId: "s4" });
    assert.equal(events.length, 2, "both carriers emitted via the legacy API");
  });

  it("still logs the phase when notifyFrontend is disabled, but emits nothing", () => {
    const { api, events, logs, emitterOverride } = createMockApi();
    const notifier = createFrontendNotifier(api as never, { enabled: () => false }, emitterOverride);

    notifier.emit({ ...BASE, phase: "waiting", attempt: 1, waitMs: 500, sessionId: "s5" });

    assert.equal(events.length, 0, "no events emitted");
    assert.ok(
      logs.some((l) => l.includes("[llm-ratelimit-guard]") && l.includes("waiting")),
      "gateway log still records the phase",
    );
  });

  it("survives a throwing emitAgentEvent (best-effort emission)", () => {
    const { api, logs, emitterOverride } = createMockApi({ emitThrows: true });
    const notifier = createFrontendNotifier(api as never, { enabled: () => true }, emitterOverride);

    assert.doesNotThrow(() => notifier.emit({ ...BASE, phase: "waiting", attempt: 1 }));
    assert.ok(
      logs.some((l) => l.includes("emit failed")),
      "failure is logged, not thrown",
    );
  });

  it("works without any session id (unrouted fallback runId)", () => {
    const { api, events, emitterOverride } = createMockApi();
    const notifier = createFrontendNotifier(api as never, { enabled: () => true }, emitterOverride);

    notifier.emit({ ...BASE, phase: "waiting", attempt: 1 });

    const assistant = events.filter((e) => e.stream === "assistant");
    assert.equal(assistant.length, 1);
    assert.equal(assistant[0]!.runId, "llm-ratelimit-guard", "stable fallback runId");
    assert.equal(assistant[0]!.sessionKey, undefined, "no fabricated routing");
  });
});
