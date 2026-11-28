# openclaw-plugin-llm-ratelimit-guard

An OpenClaw plugin that keeps agent tasks alive when an LLM provider throttles
requests. When a guarded provider rejects a streaming request with a rate-limit
error (HTTP 429), the plugin waits with configurable backoff and re-issues the
request transparently, then reports progress to the frontend.

- No changes to OpenClaw core.
- Works with any OpenAI-compatible or Anthropic-compatible provider configured
  under `models.providers`.
- On by default for every configured provider; no per-provider setup required.
- Retry pacing is fully configurable (starting delay, factor, retry count,
  single-wait cap, total-wait budget).
- Frontend progress is carried by the standard `assistant` text stream, so it
  works with any chat protocol plugin.

- Plugin id: `llm-ratelimit-guard`
- Package: `openclaw-plugin-llm-ratelimit-guard`
- Requires OpenClaw `>= 2026.8.2`

## How it works

Rate-limited providers surface the 429 as an in-stream error event. The plugin
wraps the provider's stream function and inspects those error events:

1. If an error matches a rate-limit signature **before any content was emitted**,
   the plugin swallows it, waits, and re-issues the request.
2. The agent loop only sees the final successful `done` event, so the task
   survives throttling.
3. When retries are exhausted or the wait budget is spent, the original error is
   forwarded unchanged, so OpenClaw's normal failover chain (fallback model, or a
   surfaced error when none exists) still runs.

The plugin does not own auth or model catalog. It attaches to user-configured
providers through `hookAliases` and leaves `models.providers.<id>` untouched.

## Requirements

- OpenClaw `>= 2026.8.2`
- Node.js 22+ to build from source

## Install

Build the distributable, then install it:

```bash
npm install
node scripts/build.mjs        # produces dist/index.js
npm pack                      # produces openclaw-plugin-llm-ratelimit-guard-1.0.0.tgz

openclaw plugins install ./openclaw-plugin-llm-ratelimit-guard-1.0.0.tgz
```

For local development you can link the source directory instead:

```bash
openclaw plugins install --link /abs/path/to/llm-ratelimit-guard
```

Packaged installs load `dist/index.js` (`openclaw.runtimeExtensions`), so rebuild
after changing `src/`. Source `--link` installs also require a build.

## Enable

Add the entry to `openclaw.json` and restart the gateway:

```json5
{
  plugins: {
    entries: {
      "llm-ratelimit-guard": {
        enabled: true,
      },
    },
  },
}
```

```bash
openclaw gateway restart        # or: systemctl --user restart openclaw-gateway
openclaw health | grep -i llm-ratelimit-guard
```

`enabled: true` is the only required setting. Every other option has a default.

## Configuration

All options live under `plugins.entries["llm-ratelimit-guard"].config`. The
manifest schema validates the shape; invalid values are clamped or fall back to
defaults and never prevent the gateway from starting.

### Provider scope

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `providers` | `string[]` | `[]` | Provider ids (keys under `models.providers`) to guard. Empty or omitted applies to **every** configured provider and follows live config changes, so new providers need no restart. An explicit list is an allowlist fixed at registration; restart the gateway after changing it. |

### Rate-limit detection

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `extraPatterns` | `string[]` | built-in set | Extra regexes (case-insensitive) treated as rate limits. Entries are **appended to** the built-in patterns; they never replace them. Invalid regexes are dropped. |
| `respectRetryAfterHint` | `boolean` | `true` | Prefer the response `Retry-After` hint when present. Still bounded by `maxDelayMs`. |

Built-in signatures (8):

```
Too Many Requests
API rate limit reached
429 Resource exhausted
RateLimitError
rate_limit_error
429
rate limit error
throttl
```

Use `extraPatterns` for gateway-specific wording, for example:

```json5
{ "extraPatterns": ["rate.?limit", "quota", "balance insufficient", "concurren(?:t|cy) limit"] }
```

### Retry pacing

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `backoffMode` | `"exponential" \| "fixed"` | `"exponential"` | `exponential` grows the wait each attempt. `fixed` keeps a constant interval, useful for windows that reset on a fixed schedule (for example RPM quotas). |
| `initialDelayMs` | `integer` | `1000` | First wait in exponential mode. Any value from `1` up works, e.g. `60000` starts after one minute. |
| `backoffFactor` | `number` | `2` | Multiplier applied to the wait on each retry. |
| `fixedDelayMs` | `integer` | `10000` | Constant wait in fixed mode. |
| `maxRetries` | `integer` | `15` | Retries per call (`0`–`60`). |
| `maxDelayMs` | `integer` | `120000` | Cap for a single wait. Automatically raised to at least `initialDelayMs` (exponential) or `fixedDelayMs` (fixed), so a large starting delay is not silently clamped. |
| `jitter` | `number` | `0.2` | Random jitter ratio (`0`–`1`) added to the wait to avoid synchronized retries. |
| `totalWaitCapMs` | `integer` | `1800000` | Cumulative wait budget per call (default 30 minutes). When exceeded, retries stop and the error is returned to core failover. |
| `sdkMaxRetries` | `integer` | `0` | Transport-layer retries per request. Default `0` lets the plugin own the cadence. Set to `2` to keep the SDK's fast retry for transient non-rate-limit errors. |

### Frontend notification

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `notifyFrontend` | `boolean` | `true` | Send retry progress to the frontend (assistant marker plus structured event). Disable for headless setups; retries still run and progress is still logged. |

### Example configurations

```json5
// Defaults: exponential from 1s, up to 15 retries, 30 minute budget.
{ "enabled": true }

// Fixed window (for example RPM reset every minute).
{ "backoffMode": "fixed", "fixedDelayMs": 61000, "jitter": 0 }

// Long budget to ride out a long throttle.
{ "maxRetries": 15, "maxDelayMs": 120000, "totalWaitCapMs": 1800000 }

// Gateway uses non-standard wording and should stay quiet on the frontend.
{ "extraPatterns": ["quota", "balance insufficient"], "notifyFrontend": false }

// Start after one minute; maxDelayMs is lifted automatically.
{ "initialDelayMs": 60000, "backoffFactor": 2 }
```

## Frontend notification contract

Notifications do not depend on any specific channel plugin. The primary carrier
is the `assistant` text stream, which every chat protocol plugin forwards.

### Primary carrier: assistant text marker

The plugin emits a single-line marker as an `assistant` text delta:

```
[[LLM_RATELIMIT {"phase":"waiting","provider":"maas","model":"qwen","attempt":2,"maxRetries":15,"waitMs":4000,"totalWaitedMs":6000,"ts":1760000000000}]] Model rate limited, retrying automatically (attempt 2/15, waiting ~4s). The task continues.
```

Frontend rules:

- Extract with `/\[\[LLM_RATELIMIT (\{.*?\})\]\]/`.
- On match, parse the JSON, render it as you see fit, and strip the marker from
  the message.
- On no match, render the delta as normal assistant text. The trailing sentence
  after `]]` is readable copy for frontends that do not parse markers.
- Markers are broadcast-only: they never enter the session transcript or the
  model context, so retry notices do not accumulate in the conversation.

Marker JSON shape:

```ts
type RateLimitMarkerPayload = {
  phase: "waiting" | "retrying" | "recovered" | "exhausted";
  provider: string;
  model: string;
  attempt?: number;        // retry number (waiting / retrying / recovered)
  maxRetries?: number;     // waiting
  waitMs?: number;         // pending wait (waiting)
  totalWaitedMs?: number;  // cumulative wait (waiting / recovered / exhausted)
  attempts?: number;       // retries actually performed (exhausted)
  retryable?: true;        // always present on exhausted: soft, recoverable failure
  reason?: string;         // raw gateway error, one line, capped at 200 chars
  ts: number;              // milliseconds
};
```

### Secondary carrier: structured event

The plugin also emits a structured agent event on the
`llm-ratelimit-guard.ratelimit` stream with the same payload plus `sessionId`.
Channels that only forward standard streams ignore it harmlessly. In the
structured event the cumulative wait field is named `totalWaited`, while the
marker uses `totalWaitedMs`.

### Phases

| Phase | Meaning | Suggested frontend behavior |
| --- | --- | --- |
| `waiting` | Rate limit hit, backoff started, task still running. | Show a light notice: "Model rate limited, retrying (N/M, ~Xs). Task continues." |
| `retrying` | The retry request has been sent. | Update the same notice, or ignore. |
| `recovered` | Retry succeeded and the stream resumed. | Mark the notice as resolved and fade it out. |
| `exhausted` | Retries or wait budget exhausted; error handed to core failover. | Show an error-ish notice with `attempts`. `attempts: 0` means the limit hit after content had already streamed; retrying would duplicate content, so the plugin forwards the error. |

## Failover behavior

When retries are exhausted (or the total wait budget is exceeded), the original
error event is forwarded unchanged and classified as `rate_limit`. OpenClaw's
core failover then takes over: switch to a fallback model if one is configured,
otherwise surface the 429.

A rate limit that arrives after content has already been emitted is never
retried, because re-issuing the request would duplicate output. It is reported as
`exhausted` with `attempts: 0`.

## End-to-end verification

Two mock servers are included. No real LLM gateway is needed.

### Always-rate-limited mock (port 18100)

```bash
node scripts/mock-429-server.mjs 18100
```

Control it with curl:

```bash
curl -X POST localhost:18100/__ctl/limit            # every request -> 429
curl -X POST localhost:18100/__ctl/limit?n=3        # next 3 requests -> 429
curl -X POST localhost:18100/__ctl/keyword?enable=1 # 429 when chat contains "trigger-ratelimit"
curl -X POST localhost:18100/__ctl/ok               # back to normal
curl localhost:18100/__ctl/status
```

The 429 responses alternate between plain and `Retry-After` variants, and both
carry `Too Many Requests`, so detection and hint handling are both exercised.

Point a provider at it:

```json5
{
  models: {
    providers: {
      mock429: {
        baseUrl: "http://127.0.0.1:18100/v1",
        apiKey: "mock-key",
        api: "openai-completions",
        models: [{ id: "mock-model", name: "Mock", contextWindow: 32000, maxTokens: 4096 }],
      },
    },
  },
  plugins: {
    entries: {
      "llm-ratelimit-guard": {
        enabled: true,
        config: { providers: ["mock429"], initialDelayMs: 200, maxRetries: 5 },
      },
    },
  },
}
```

Then restart the gateway, send a message, and watch the gateway log for
`[llm-ratelimit-guard] rate-limited; waiting ...`.

### Cycling mock (ports 18110 / 18111 / 18112)

Each server replies with 3 normal answers followed by 3 rate-limited answers,
repeating. Run one in the background:

```bash
node scripts/mock-llm-18110.mjs start
node scripts/mock-llm-18110.mjs stop
node scripts/mock-llm-18110.mjs          # foreground, for debugging

curl -s localhost:18110/__ctl/status
curl -s -X POST localhost:18110/__ctl/reset
```

Register `http://127.0.0.1:18110/v1` as an `openai-completions` provider the same
way as above.

## Build and test

```bash
npm install
node scripts/build.mjs
node --test tests/*.test.ts
```

## Troubleshooting

**Confirm the plugin is active.** Search the gateway log for
`llm-ratelimit-guard`. When a marker is sent, the exact wire text is logged:

```
[llm-ratelimit-guard] frontend << assistant (...): [[LLM_RATELIMIT {...}]] ...
[llm-ratelimit-guard] frontend << llm-ratelimit-guard.ratelimit: {...}
```

**Retries do not trigger.** Check that the gateway error text matches one of the
built-in signatures; if not, add it to `extraPatterns`.

**Provider is not guarded.** Make sure its id is a key under `models.providers`,
and either leave `providers` empty or list that key.

**Billing.** A retry is a full request re-send. The plugin only re-sends after a
matched rate-limit error; normal responses are never re-sent.

## License

MIT
