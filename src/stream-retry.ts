/**
 * Core stream retry wrapper mounted via provider plugin `wrapStreamFn`.
 *
 * The inner (native) streamFn surfaces a 429 as an in-stream terminal
 * `{type:"error"}` event — openai-completions catches the HTTP error and pushes
 * it instead of throwing (openclaw src/llm/providers/openai-completions.ts).
 * This wrapper consumes the inner stream, intercepts rate-limit errors that
 * arrived *before any content was emitted*, waits with exponential backoff, and
 * re-issues the request transparently. The agent loop only ever sees the final
 * successful `done` event, so the task survives throttling. When retries are
 * exhausted the original error event is forwarded verbatim, keeping the 429
 * wording intact so core failover classification (`rate_limit`) and session
 * suspension keep working.
 */

import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  SimpleStreamOptions,
} from "openclaw/plugin-sdk/llm";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import { computeBackoff, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import type { EffectiveConfig } from "./config.ts";
import { extractRetryAfterMs } from "./rate-limit-signal.ts";
import type { RetryEventSink } from "./notifier.ts";

export type RateLimitRetryReporter = {
  onWaiting(info: {
    attempt: number;
    waitMs: number;
    totalWaitedAfter: number;
    /** Raw rate-limit error text from the gateway, for frontend display. */
    reason?: string;
    /** Owning session, from the per-request stream options. */
    sessionId?: string;
  }): void;
  onRetry(attempt: number, sessionId?: string): void;
  onRecovered(info: { attempt: number; totalWaited: number; sessionId?: string }): void;
  onExhausted(info: { attempts: number; totalWaited: number; reason?: string; sessionId?: string }): void;
};

export function wrapStreamWithRateLimitRetry(params: {
  inner: StreamFn;
  provider: string;
  modelId: string;
  cfg: EffectiveConfig;
  reporter?: Pick<RateLimitRetryReporter, "onWaiting" | "onRetry" | "onRecovered" | "onExhausted">;
}): StreamFn {
  const { inner, cfg, reporter } = params;

  return (model: Model, context: Context, options?: SimpleStreamOptions) => {
    const outer = createAssistantMessageEventStream();

    void (async () => {
      let attempt = 0;
      let totalWaitedMs = 0;
      let lastRateLimitError: AssistantMessageEvent | undefined;
      // Session routing for notifier events. The agent loop spreads
      // AgentLoopConfig (which carries sessionId) into the stream options, so
      // this is the owning session of THIS request — unlike a global
      // "latest session" tracker it cannot misroute under concurrency.
      const sessionId = options?.sessionId as string | undefined;

      try {
        // Transport-layer retries are suppressed per request so this wrapper
        // owns the retry pacing: the SDK's built-in fast retry would otherwise
        // re-fire a 429 twice (honoring Retry-After) inside every attempt,
        // hitting an already-throttled gateway and diluting the configured
        // backoff (openai-completions passes options.maxRetries through to the
        // SDK client; providers that ignore the field are unaffected).
        const innerOptions = { ...(options ?? {}), maxRetries: cfg.sdkMaxRetries } as typeof options;

        while (true) {
          let started = false; // content already pushed to the outer stream this attempt
          let retryThis = false;

          // StreamFn may return a promise of the stream; await normalizes the
          // union type (and is a no-op for the non-promise branch).
          const innerStream = await inner(model, context, innerOptions);
          for await (const ev of innerStream) {
            if (ev.type === "start") started = true;

            if (ev.type === "error" && !options?.signal?.aborted) {
              const isRateLimited = cfg.signalMatcher.isRateLimit(ev.error?.errorMessage);
              if (isRateLimited && !started) {
                lastRateLimitError = ev;
                if (attempt < cfg.maxRetries) {
                  retryThis = true;
                  break; // swallow this error; nothing has reached the outer stream yet
                }
                reporter?.onExhausted({
                  attempts: attempt,
                  totalWaited: totalWaitedMs,
                  reason: extractErrorMessage(lastRateLimitError),
                  sessionId,
                });
              } else if (isRateLimited && started) {
                // Mid-stream rate limit after content was emitted: replaying
                // would duplicate content, so the error passes through — but
                // the frontend still deserves to know it was throttling and
                // not a hard failure (attempts=0 distinguishes this case).
                reporter?.onExhausted({
                  attempts: 0,
                  totalWaited: totalWaitedMs,
                  reason: extractErrorMessage(ev),
                  sessionId,
                });
              }
            }

            outer.push(ev);
            if (ev.type === "done" || ev.type === "error") {
              if (ev.type === "done" && attempt > 0) {
                reporter?.onRecovered({ attempt, totalWaited: totalWaitedMs, sessionId });
              }
              return;
            }
          }

          // Inner stream ended without a terminal event (transport quirk):
          // nothing sane to retry against — surface the last rate-limit error
          // if we have one, otherwise just end cleanly.
          if (!retryThis) {
            if (lastRateLimitError && !started) {
              outer.push(lastRateLimitError);
            }
            return;
          }

          const errorMessage = extractErrorMessage(lastRateLimitError);
          const hintMs = cfg.respectRetryAfterHint ? extractRetryAfterMs(errorMessage) : undefined;
          // Two pacing modes (design §2.4.1): exponential grows per attempt,
          // fixed stays constant — both honor jitter and the maxDelayMs cap.
          const computedMs =
            cfg.backoffMode === "fixed"
              ? applyJitter(cfg.fixedDelayMs, cfg.jitter)
              : computeBackoff(
                  {
                    initialMs: cfg.initialDelayMs,
                    maxMs: cfg.maxDelayMs,
                    factor: cfg.backoffFactor,
                    jitter: cfg.jitter,
                  },
                  attempt + 1,
                );
          const waitMs = Math.min(hintMs ?? computedMs, cfg.maxDelayMs);

          if (totalWaitedMs + waitMs > cfg.totalWaitCapMs) {
            reporter?.onExhausted({
              attempts: attempt,
              totalWaited: totalWaitedMs,
              reason: errorMessage,
              sessionId,
            });
            if (lastRateLimitError) outer.push(lastRateLimitError);
            return;
          }

          reporter?.onWaiting({
            attempt: attempt + 1,
            waitMs,
            totalWaitedAfter: totalWaitedMs + waitMs,
            reason: errorMessage,
            sessionId,
          });
          await sleepWithAbort(waitMs, options?.signal); // rejects on user abort
          attempt += 1;
          totalWaitedMs += waitMs;
          reporter?.onRetry(attempt, sessionId);
        }
      } catch (error) {
        // Abort during the backoff sleep (or unexpected wrapper bug): forward
        // the original rate-limit error rather than surfacing wrapper noise.
        if (lastRateLimitError) {
          outer.push(lastRateLimitError);
        } else {
          outer.push({
            type: "error",
            reason: options?.signal?.aborted ? "aborted" : "error",
            error: {
              role: "assistant",
              content: [],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: options?.signal?.aborted ? "aborted" : "error",
              errorMessage: error instanceof Error ? error.message : String(error),
              timestamp: Date.now(),
            },
          });
        }
      } finally {
        outer.end();
      }
    })();

    return outer;
  };
}

function extractErrorMessage(ev: AssistantMessageEvent | undefined): string | undefined {
  if (!ev || ev.type !== "error") return undefined;
  return (ev.error as { errorMessage?: string } | undefined)?.errorMessage;
}

/**
 * Fixed-interval pacing: same jitter semantics as computeBackoff
 * (base × jitter × random, added on top of the base delay).
 */
function applyJitter(baseMs: number, jitter: number): number {
  return Math.round(baseMs + baseMs * jitter * Math.random());
}

/** Convenience adapter for the notifier sink (keeps stream-retry decoupled). */
export function reporterFromSink(
  provider: string,
  modelId: string,
  cfg: EffectiveConfig,
  sink: RetryEventSink,
): RateLimitRetryReporter {
  return {
    onWaiting: (info) =>
      sink.emit({
        phase: "waiting",
        provider,
        model: modelId,
        attempt: info.attempt,
        waitMs: info.waitMs,
        totalWaited: info.totalWaitedAfter,
        maxRetries: cfg.maxRetries,
        reason: info.reason,
        sessionId: info.sessionId,
      }),
    onRetry: (attempt, sessionId) =>
      sink.emit({ phase: "retrying", provider, model: modelId, attempt, sessionId }),
    onRecovered: (info) =>
      sink.emit({
        phase: "recovered",
        provider,
        model: modelId,
        attempt: info.attempt,
        totalWaited: info.totalWaited,
        sessionId: info.sessionId,
      }),
    onExhausted: (info) =>
      sink.emit({
        phase: "exhausted",
        provider,
        model: modelId,
        attempts: info.attempts,
        totalWaited: info.totalWaited,
        reason: info.reason,
        sessionId: info.sessionId,
      }),
  };
}
