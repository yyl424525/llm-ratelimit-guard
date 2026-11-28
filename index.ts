/**
 * llm-ratelimit-guard — generic LLM rate-limit (429) retry guard.
 *
 * Registers a provider-plugin runtime hook layer over user-configured custom
 * providers (via `hookAliases`, same pattern as the bundled volcengine plugin).
 * It does NOT own auth or catalog: the user's existing `models.providers.<id>`
 * config (baseUrl/apiKey) keeps working unchanged. When the wrapped provider
 * returns a rate-limited stream error, the wrapper retries with exponential
 * backoff inside the stream, keeping the agent task alive, and reports
 * progress to the frontend through plugin-scoped agent events.
 */

import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { coerceConfig, type EffectiveConfig } from "./src/config.ts";
import { createLiveHookAliases, resolveHookAliases } from "./src/hook-aliases.ts";
import { createConfiguredProviderIdReader } from "./src/live-provider-ids.ts";
import { createFrontendNotifier, type RetryEventSink } from "./src/notifier.ts";
import { wrapStreamWithRateLimitRetry, reporterFromSink } from "./src/stream-retry.ts";

const PLUGIN_ID = "llm-ratelimit-guard";

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "LLM Rate Limit Guard",
  description:
    "Retries rate-limited (429) LLM stream requests with exponential backoff and notifies the frontend, so agent tasks survive provider throttling",
  register(api: OpenClawPluginApi) {
    const cfg: EffectiveConfig = coerceConfig(api.pluginConfig);

    // Provider scope for the guard. Explicit `providers` list wins (opt-in
    // allowlist); when empty/omitted the guard applies to every provider id
    // configured under `models.providers` — i.e. all model requests may get
    // rate-limit retry. The explicit allowlist is fixed at register time, while
    // the "all configured providers" scope is resolved live from the current
    // runtime config, so a models-only hot reload (which never re-runs
    // register()) is picked up by the next request without a gateway restart.
    const hookAliases =
      cfg.providers.length > 0
        ? resolveHookAliases(cfg.providers, [])
        : createLiveHookAliases(createConfiguredProviderIdReader(api));

    const notifier: RetryEventSink = createFrontendNotifier(api, {
      enabled: () => cfg.notifyFrontend,
    });

    api.registerProvider({
      id: PLUGIN_ID,
      label: "LLM Rate Limit Guard",
      // Runtime-hook-only interception of configured providers.
      // hookAliases (not aliases) so these ids never appear as user-facing
      // provider ids in auth/setup surfaces.
      hookAliases,
      auth: [],
      wrapStreamFn: (ctx) => {
        if (!ctx.streamFn) return undefined;
        return wrapStreamWithRateLimitRetry({
          inner: ctx.streamFn,
          provider: ctx.provider,
          modelId: ctx.modelId,
          cfg,
          reporter: reporterFromSink(ctx.provider, ctx.modelId, cfg, notifier),
        });
      },
      // Safety net for rate-limit wording the core text heuristics might miss:
      // an accurate rate_limit classification routes the exhausted error into
      // session suspension (auto-resume) instead of a hard surface_error.
      classifyFailoverReason: ({ errorMessage }) =>
        cfg.signalMatcher.isRateLimit(errorMessage) ? "rate_limit" : undefined,
    });
  },
});
