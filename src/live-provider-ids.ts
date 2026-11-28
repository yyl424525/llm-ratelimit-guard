/**
 * Current `models.providers` key set, resolved on demand.
 *
 * Provider-hook matching must follow the live config: a models-only config edit
 * is a hot reload that never re-runs plugin register(), so a register-time
 * snapshot would leave providers added at runtime unguarded until restart.
 * `api.runtime.config.current()` exposes the current process config snapshot;
 * when it is unavailable (older host, registration-time access) we fall back to
 * the register-time snapshot so behavior degrades to the previous one.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

type ProviderMapConfig = {
  models?: { providers?: Record<string, unknown> };
};

const NO_PROVIDER_IDS: readonly string[] = [];

/**
 * Builds a reader returning the provider ids configured right now.
 *
 * @param api Plugin API; only `config` (register-time snapshot) and `runtime`
 *   (current config accessor) are used.
 */
export function createConfiguredProviderIdReader(
  api: Pick<OpenClawPluginApi, "config" | "runtime">,
): () => readonly string[] {
  const registrationSnapshot = readProviderIds(api.config);
  const byConfigObject = new WeakMap<object, readonly string[]>();
  return () => {
    const current = readCurrentConfig(api);
    if (!current) {
      return registrationSnapshot;
    }
    const cached = byConfigObject.get(current);
    if (cached) {
      return cached;
    }
    const providerIds = readProviderIds(current);
    byConfigObject.set(current, providerIds);
    return providerIds;
  };
}

function readProviderIds(config: unknown): readonly string[] {
  const providers = (config as ProviderMapConfig | undefined)?.models?.providers;
  if (!providers || typeof providers !== "object") {
    return NO_PROVIDER_IDS;
  }
  return Object.keys(providers);
}

function readCurrentConfig(api: Pick<OpenClawPluginApi, "runtime">): object | undefined {
  try {
    const current = api.runtime?.config?.current?.();
    return current && typeof current === "object" ? current : undefined;
  } catch {
    return undefined;
  }
}
