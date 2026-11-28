/**
 * Resolution of the provider ids the rate-limit guard intercepts (hookAliases).
 *
 * Semantics (mirrors the operator-facing contract):
 *  - When the user explicitly lists `providers` in the plugin config, the guard
 *    only wraps exactly those provider ids (an opt-in allowlist).
 *  - When `providers` is empty/omitted, the guard wraps every provider id that
 *    is currently configured under `models.providers` in openclaw.json — i.e.
 *    rate-limit retry applies to all model requests, no provider restriction.
 *
 * The host matches hookAliases by exact provider id, so "all providers" must be
 * expressed as the concrete list of configured ids resolved at register time.
 */

/**
 * Returns the provider ids to guard.
 *
 * @param configuredProviders The plugin's explicit `providers` allowlist (may be empty).
 * @param configuredProviderIds All provider ids present in `models.providers`.
 */
export function resolveHookAliases(
  configuredProviders: readonly string[],
  configuredProviderIds: readonly string[],
): string[] {
  if (configuredProviders.length > 0) {
    return [...configuredProviders];
  }
  return [...configuredProviderIds];
}

/** Matches canonical array index strings ("0", "1", ...) without leading zeros. */
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

/**
 * Live, array-shaped view of the guarded provider ids.
 *
 * The host stores `hookAliases` once, at register time, and matches it by exact
 * provider id on every request. A models-only config edit is a *hot* reload that
 * never re-runs register(), so a plain array would leave newly added providers
 * unguarded until the gateway restarts. The host only ever reads the alias list
 * (`[...hookAliases]`, `.some()`, `.map()`), so this proxy resolves the id list
 * on each read and the next request picks up the current `models.providers`.
 *
 * @param readProviderIds Resolves the provider ids to guard right now.
 */
export function createLiveHookAliases(readProviderIds: () => readonly string[]): string[] {
  return new Proxy([] as string[], {
    get(target, property, receiver) {
      const providerIds = readProviderIds();
      if (property === "length") {
        return providerIds.length;
      }
      if (property === Symbol.iterator) {
        return providerIds[Symbol.iterator].bind(providerIds);
      }
      if (typeof property === "string" && ARRAY_INDEX.test(property)) {
        return providerIds[Number(property)];
      }
      const value = Reflect.get(providerIds as object, property, receiver);
      return typeof value === "function" ? value.bind(providerIds) : value;
    },
  });
}
