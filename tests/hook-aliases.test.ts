import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createLiveHookAliases, resolveHookAliases } from "../src/hook-aliases.ts";

describe("resolveHookAliases", () => {
  it("uses the explicit providers allowlist when configured", () => {
    const configuredProviderIds = ["openai", "anthropic", "maas"];
    const aliases = resolveHookAliases(["maas"], configuredProviderIds);
    assert.deepEqual(aliases, ["maas"]);
  });

  it("returns a copy, not the same array reference", () => {
    const providers = ["maas"];
    const aliases = resolveHookAliases(providers, []);
    assert.notEqual(aliases, providers);
    assert.deepEqual(aliases, ["maas"]);
  });

  it("guards every configured provider when providers is empty", () => {
    const configuredProviderIds = ["openai", "anthropic", "maas"];
    const aliases = resolveHookAliases([], configuredProviderIds);
    assert.deepEqual(aliases, ["openai", "anthropic", "maas"]);
  });

  it("guards every configured provider when providers is omitted", () => {
    const configuredProviderIds = ["openai", "anthropic", "maas"];
    const aliases = resolveHookAliases([], configuredProviderIds);
    assert.deepEqual(aliases, ["openai", "anthropic", "maas"]);
  });

  it("returns an empty list when both are empty", () => {
    const aliases = resolveHookAliases([], []);
    assert.deepEqual(aliases, []);
  });
});

describe("createLiveHookAliases", () => {
  it("reflects provider ids added after registration", () => {
    let providerIds = ["maas"];
    const aliases = createLiveHookAliases(() => providerIds);

    assert.deepEqual([...aliases], ["maas"]);

    providerIds = ["maas", "backup"];
    assert.deepEqual([...aliases], ["maas", "backup"]);
    assert.equal(aliases.length, 2);
    assert.equal(aliases[1], "backup");
    assert.ok(aliases.some((id) => id === "backup"));
    assert.ok(aliases.includes("backup"));
  });

  it("is still live when the host shallow-copies the provider registration", () => {
    const providerIds = ["maas"];
    const provider = {
      id: "llm-ratelimit-guard",
      hookAliases: createLiveHookAliases(() => providerIds),
    };
    // The host copies the provider object (`Object.assign`) but keeps the
    // hookAliases value by reference, and matches via `[...hookAliases]`.
    const registration = { ...provider };

    providerIds.push("backup");
    assert.deepEqual([...(registration.hookAliases ?? [])], ["maas", "backup"]);
  });

  it("reports an empty list when no provider is configured", () => {
    const aliases = createLiveHookAliases(() => []);
    assert.equal(aliases.length, 0);
    assert.deepEqual([...aliases], []);
  });
});
