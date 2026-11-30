/**
 * Frontend notification bridge.
 *
 * Carrier strategy (protocol-agnostic, zero channel-plugin changes):
 *
 * - PRIMARY: assistant-stream text markers. `assistant` is the one agent event
 *   stream every chat protocol plugin forwards — channel plugins convert
 *   `data.delta` into TEXT_MESSAGE_* events, AG-UI and any other chat protocol
 *   do the equivalent. The marker is a single line: machine-parseable compact
 *   JSON inside a `[[LLM_RATELIMIT {...}]]` envelope followed by
 *   human-readable copy. Frontends that parse the envelope get structured
 *   data; frontends that don't (or other customers' stock UIs) still show a
 *   sensible sentence instead of noise.
 * - SECONDARY: plugin-scoped `llm-ratelimit-guard.ratelimit` stream events
 *   (full structured payload). Channels that only whitelist standard streams
 *   drop these today; a channel can add one line to forward them later.
 *
 * Assistant markers are broadcast-only (openclaw src/infra/agent-events.ts):
 * they reach live channel subscribers but never enter the session transcript
 * or the model context, so retry notices don't pollute the conversation.
 *
 * Session targeting comes from the per-request `options.sessionId` the agent
 * loop passes into the wrapped streamFn; the store session key is reverse-
 * looked up from it (resolveSessionKeyForSessionId) so concurrent sessions
 * never misroute. Emission is best-effort too: the retry is the critical
 * path, a failed emit is only logged.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
// Core agent-event emitter re-exported by the public SDK. We use it instead of
// api.emitAgentEvent because the plugin facade routes the latter through
// emitPluginAgentEvent's origin guard, which rejects non-bundled plugins from
// emitting host-owned streams — "assistant" is reserved for bundled plugins, so
// that path returns {emitted:false} for this plugin. The core emitter has no
// origin guard and drops straight into the gateway broadcast stream.
import { emitAgentEvent as coreEmitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";

export const RATELIMIT_EVENT_STREAM = "llm-ratelimit-guard.ratelimit";

/**
 * Best-effort sessionKey resolution for the owning run.
 *
 * The streamFn receives the gateway's internal `sessionId` (a random UUID), not
 * the store session key the channel registered. If we emit the marker WITHOUT a
 * sessionKey, the gateway broadcast handler falls back to
 * resolveSessionKeyForRun, which normalizes the store key to its request-level
 * form (`agent:main:main` → `main`) — and channel plugins that route strictly
 * on the store key (`agent:main:main`) drop the event as unregistered.
 * Normal assistant traffic is immune because chat.send registers a chatLink keyed
 * by clientRunId that resolves to the full store key; a plugin-emitted event has
 * no chatLink, so it needs the explicit key. We reverse-lookup the store key
 * from sessionId once per session and cache it.
 */
const sessionKeyBySessionId = new Map<string, string>();

function resolveSessionKeyForSessionId(
  api: OpenClawPluginApi,
  sessionId: string | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  const cached = sessionKeyBySessionId.get(sessionId);
  if (cached !== undefined) return cached || undefined;
  const runtime = (api as unknown as {
    runtime?: {
      config?: { current?: () => { session?: { store?: string }; agents?: { list?: Array<{ id: string }> } } };
      agent?: {
        session?: {
          resolveStorePath?: (store: string | undefined, opts: { agentId: string }) => string;
          listSessionEntries?: (params?: {
            agentId?: string;
            storePath?: string;
          }) => Array<{ sessionKey: string; entry?: { sessionId?: string } }>;
        };
      };
    };
  }).runtime;
  try {
    const cfg = runtime?.config?.current?.();
    const agentEntries =
      cfg?.agents?.list && cfg.agents.list.length > 0 ? cfg.agents.list : [{ id: "main" }];
    for (const agent of agentEntries) {
      const storePath = runtime?.agent?.session?.resolveStorePath?.(cfg?.session?.store, {
        agentId: agent.id,
      });
      const entries = storePath
        ? runtime?.agent?.session?.listSessionEntries?.({ agentId: agent.id, storePath })
        : undefined;
      if (!entries) continue;
      for (const summary of entries) {
        if (summary?.entry?.sessionId === sessionId) {
          sessionKeyBySessionId.set(sessionId, summary.sessionKey);
          return summary.sessionKey;
        }
      }
    }
  } catch (error) {
    api.logger?.debug?.(
      `[llm-ratelimit-guard] sessionKey lookup failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  sessionKeyBySessionId.set(sessionId, "");
  return undefined;
}

/** Frontend contract: `/\[\[LLM_RATELIMIT (\{.*?\})\]\]/` captures the JSON. */
export const RATELIMIT_MARKER_PREFIX = "[[LLM_RATELIMIT ";

export type RateLimitPhase = "waiting" | "retrying" | "recovered" | "exhausted";

/**
 * Payload shape must stay JSON-value-compatible: emitAgentEvent's `data` is
 * typed as recursive PluginJsonValue, and this object crosses the gateway
 * protocol to the frontend.
 */
export type RateLimitRetryEventPayload = {
  phase: RateLimitPhase;
  provider: string;
  model: string;
  /** 1-based retry number this wait/retry corresponds to. */
  attempt?: number;
  /** Planned wait before the next attempt (phase=waiting). */
  waitMs?: number;
  /** Cumulative backoff time after the pending wait (phase=waiting/recovered/exhausted). */
  totalWaited?: number;
  /** Total retries actually performed (phase=exhausted). */
  attempts?: number;
  /** Configured retry ceiling, for frontend progress display. */
  maxRetries?: number;
  /**
   * Raw gateway rate-limit error text (waiting/exhausted). Sanitized to one
   * line, capped at 200 chars, and brace-neutralized before embedding in the
   * marker so the frontend's non-greedy `}]]` extraction regex stays
   * unambiguous. Frontends decide themselves whether to surface it.
   */
  reason?: string;
  /** Emitter-added fields (not part of the producer-facing payload above). */
  sessionId?: string;
  ts?: number;
};

export type RetryEventSink = {
  emit(payload: RateLimitRetryEventPayload): void;
};

/**
 * Flat JSON embedded in the marker envelope. Kept single-level on purpose:
 * the frontend extraction regex is non-greedy up to `]]`, and nested braces
 * in strings (provider/model ids) would break naive parsers.
 */
function markerJson(p: RateLimitRetryEventPayload): Record<string, string | number | boolean> {
  return {
    phase: p.phase,
    provider: p.provider,
    model: p.model,
    ...(p.attempt !== undefined ? { attempt: p.attempt } : {}),
    ...(p.maxRetries !== undefined ? { maxRetries: p.maxRetries } : {}),
    ...(p.waitMs !== undefined ? { waitMs: p.waitMs } : {}),
    ...(p.totalWaited !== undefined ? { totalWaitedMs: p.totalWaited } : {}),
    ...(p.attempts !== undefined ? { attempts: p.attempts } : {}),
    ...(p.phase === "exhausted" ? { retryable: true } : {}),
    ...(p.reason !== undefined ? { reason: sanitizeReason(p.reason) } : {}),
    ts: p.ts ?? Date.now(),
  };
}

const REASON_MAX_CHARS = 200;

/**
 * Make a raw gateway error safe to embed in the single-line marker:
 * newlines collapse to spaces (marker must stay one line), ASCII `}` becomes
 * the full-width `｝` so a literal `}]]` inside the text can never terminate
 * the frontend's non-greedy extraction regex early, and the result is capped.
 */
export function sanitizeReason(text: string): string {
  const oneLine = text.replace(/[\r\n\t]+/g, " ").trim();
  const braceSafe = oneLine.replace(/\}/g, "｝");
  return braceSafe.length > REASON_MAX_CHARS ? `${braceSafe.slice(0, REASON_MAX_CHARS)}…` : braceSafe;
}

function secs(ms: number): string {
  return String(Math.round((ms / 1000) * 10) / 10);
}

/** Human-readable copy rendered after the envelope for non-parsing frontends. */
function humanCopy(p: RateLimitRetryEventPayload): string {
  switch (p.phase) {
    case "waiting":
      return `Model rate limited, retrying automatically (attempt ${p.attempt ?? "?"}/${p.maxRetries ?? "?"}, waiting ~${secs(p.waitMs ?? 0)}s). The task continues.`;
    case "retrying":
      return `Model rate limited, retry attempt ${p.attempt ?? "?"} started.`;
    case "recovered":
      return `Rate limit recovered after ~${secs(p.totalWaited ?? 0)}s. The task continues.`;
    case "exhausted":
      // attempts=0 means the rate limit hit mid-stream after content had been
      // emitted: retrying would duplicate content, so the error passes through.
      return p.attempts === 0
        ? `Rate limit hit mid-stream. Not retrying to avoid duplicated content; handing off to failover.`
        : `Rate limit persists after ${p.attempts} retries (~${secs(p.totalWaited ?? 0)}s). Handing off to failover.`;
  }
}

/** Single-line, dual-read marker: `[[LLM_RATELIMIT {json}]] human-readable copy`. */
export function formatRateLimitMarker(p: RateLimitRetryEventPayload): string {
  return `${RATELIMIT_MARKER_PREFIX}${JSON.stringify(markerJson(p))}]] ${humanCopy(p)}`;
}

/** Emitter signature injectable into createFrontendNotifier (test override). */
export type AgentEventEmitter = (event: {
  runId: string;
  stream: string;
  sessionKey?: string;
  data: unknown;
}) => { emitted: boolean; reason?: string };

export function createFrontendNotifier(
  api: OpenClawPluginApi,
  opts: { enabled: () => boolean },
  emitterOverride?: AgentEventEmitter,
): RetryEventSink {
  // Session targeting comes from the per-request `options.sessionId` the agent
  // loop passes into the wrapped streamFn (it spreads AgentLoopConfig, which
  // carries sessionId). We previously tracked the "latest" session via the
  // stream_options_modifier hook, but that hook is never dispatched by the
  // gateway build — every event went out without a sessionKey and channels
  // dropped it — and a single latest-value would also misroute under
  // concurrent sessions. Per-request payload.sessionId fixes both.
  //
  const eventsApi = (api as unknown as {
    agent?: { events?: { emitAgentEvent?: unknown } };
  }).agent?.events;
  // Prefer the public SDK's core emitter (see import note): it never rejects an
  // event (no origin guard), so we wrap it to keep the {emitted} result shape
  // the call sites below check. Fall back to the facade only on hosts where the
  // SDK export is unavailable.
  const emitAgentEvent =
    emitterOverride ??
    (typeof coreEmitAgentEvent === "function"
      ? ((p: {
          runId: string;
          stream: string;
          sessionKey?: string;
          data: unknown;
        }) => {
          coreEmitAgentEvent(p as Parameters<typeof coreEmitAgentEvent>[0]);
          return { emitted: true };
        })
      : typeof eventsApi?.emitAgentEvent === "function"
        ? (eventsApi.emitAgentEvent as (p: {
            runId: string;
            stream: string;
            sessionKey?: string;
            data: unknown;
          }) => { emitted: boolean; reason?: string }).bind(eventsApi)
        : // Deprecated fallback kept deliberately for older host builds.
          (api.emitAgentEvent as typeof api.emitAgentEvent).bind(api));

  return {
    emit(payload) {
      // Gateway-log the retry progress unconditionally so the plugin is
      // observable without any frontend subscribed to the event stream.
      logPhase(api, payload);
      if (!opts.enabled()) return;
      const sessionId = payload.sessionId?.trim() || undefined;
      // Emit WITH the store sessionKey (reverse-looked up from sessionId): the
      // gateway broadcast handler prefers eventSessionKey over its own
      // resolveSessionKeyForRun normalization, so the marker reaches the channel
      // with the exact key the channel registered (agent:main:main), instead of
      // the request-level form (main) that gets dropped as unregistered.
      const sessionKey = resolveSessionKeyForSessionId(api, sessionId);
      // runId = the owning session's id; sessionId doubles as the run/store key.
      const runId = sessionId ?? "llm-ratelimit-guard";

      // Primary carrier: assistant text marker (forwarded by every chat
      // protocol plugin; renders as a normal line in non-parsing frontends).
      try {
        const marker = formatRateLimitMarker(payload);
        // Log the exact wire text so the data the frontend parses (regex
        // `[[LLM_RATELIMIT {…}]]`) is observable in the gateway log without
        // any channel subscriber attached. info level: rate limits are rare,
        // so this stays quiet in the common path.
        api.logger?.info?.(
          `[llm-ratelimit-guard] frontend << assistant (runId=${runId}, sessionId=${sessionId ?? "n/a"}, sessionKey=${sessionKey ?? "n/a"}): ${marker}`,
        );
        const result = emitAgentEvent({
          runId,
          stream: "assistant",
          sessionKey,
          data: { text: marker, delta: marker },
        });
        if (result && result.emitted === false) {
          api.logger?.debug?.(
            `[llm-ratelimit-guard] assistant marker not emitted: ${result.reason ?? "unknown"}`,
          );
        }
      } catch (error) {
        api.logger?.debug?.(
          `[llm-ratelimit-guard] assistant marker emit failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      // Secondary carrier: structured plugin-scoped event for channels that
      // whitelist custom streams (dropped harmlessly by those that don't).
      try {
        const eventData = { ...payload, ts: Date.now() };
        // Log the exact structured payload. Note its field names differ from
        // the marker's (totalWaited here vs totalWaitedMs in the marker — see
        // user manual §1.6.4); the log is the ground truth for that contract.
        api.logger?.info?.(
          `[llm-ratelimit-guard] frontend << ${RATELIMIT_EVENT_STREAM}: ${JSON.stringify(eventData)}`,
        );
        const result = emitAgentEvent({
          runId,
          stream: RATELIMIT_EVENT_STREAM,
          sessionKey,
          data: eventData,
        });
        if (result && result.emitted === false) {
          api.logger?.debug?.(
            `[llm-ratelimit-guard] rate-limit event not emitted: ${result.reason ?? "unknown"}`,
          );
        }
      } catch (error) {
        api.logger?.debug?.(
          `[llm-ratelimit-guard] rate-limit event emit failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  };
}

function logPhase(api: OpenClawPluginApi, p: RateLimitRetryEventPayload): void {
  const target = `${p.provider}/${p.model}`;
  const line = (() => {
    switch (p.phase) {
      case "waiting":
        return `rate-limited; waiting ${(p.waitMs ?? 0) / 1000}s before retry ${p.attempt}/${p.maxRetries} (${target}, session=${p.sessionId ?? "n/a"})`;
      case "retrying":
        return `retry ${p.attempt} starts now (${target})`;
      case "recovered":
        return `retry ${p.attempt} succeeded after ${((p.totalWaited ?? 0) / 1000).toFixed(1)}s total wait — task continues (${target})`;
      case "exhausted":
        return `retries exhausted (${p.attempts} done, ${((p.totalWaited ?? 0) / 1000).toFixed(1)}s waited); handing error back to core failover (${target})`;
    }
  })();
  if (line) api.logger?.info?.(`[llm-ratelimit-guard] ${line}`);
}
