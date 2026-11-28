#!/usr/bin/env node
/**
 * Mock OpenAI-compatible server that rate-limits on demand — for end-to-end
 * verification of the llm-ratelimit-guard plugin without a real LLM gateway.
 *
 * Usage:
 *   node scripts/mock-429-server.mjs [port]            # default 18100
 *
 * Control endpoints (curl):
 *   curl -X POST localhost:18100/__ctl/limit           # every request → 429
 *   curl -X POST localhost:18100/__ctl/limit?n=3       # next 3 requests → 429
 *   curl -X POST localhost:18100/__ctl/keyword?enable=1 # say "trigger-ratelimit" in chat → 429
 *   curl -X POST localhost:18100/__ctl/ok              # back to normal
 *
 * The 429 response alternates wording so both detection paths are exercised
 * (with and without Retry-After hint). Both wordings carry "Too Many Requests"
 * so they hit the plugin's built-in rate-limit signal (config.ts
 * DEFAULT_EXTRA_PATTERNS) regardless of which variant a request lands on.
 *
 * Then point a throwaway provider at it in openclaw.json:
 *   models.providers.mock429 = {
 *     baseUrl: "http://127.0.0.1:18100/v1",
 *     apiKey: "mock-key",
 *     api: "openai-completions",
 *     models: [{ id: "mock-model", name: "Mock", contextWindow: 32000, maxTokens: 4096 }]
 *   }
 * and plugins.entries["llm-ratelimit-guard"].config.providers = ["mock429"]
 */
import http from "node:http";

const port = Number(process.argv[2] ?? 18100);
let remaining429 = 0; // Infinity = always limit; 0 = healthy
let requestCount = 0;
// Keyword mode: any chat request whose content mentions the keyword → 429.
// Lets a human trigger rate limiting from the Control UI by simply typing it.
const KEYWORD = "trigger-ratelimit";
let keywordMode = true;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);

  // ── Control plane ──────────────────────────────────────────────────────
  if (url.pathname === "/__ctl/keyword" && req.method === "POST") {
    const enable = url.searchParams.get("enable");
    keywordMode = enable === null ? !keywordMode : enable === "1" || enable === "true";
    console.log(`[mock-429] keyword mode ${keywordMode ? "ON (say \"${KEYWORD}\" to trigger 429)" : "OFF"}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keywordMode, keyword: keywordMode ? KEYWORD : null }));
    return;
  }
  if (url.pathname === "/__ctl/limit" && req.method === "POST") {
    const n = url.searchParams.get("n");
    remaining429 = n === null ? Infinity : Number(n);
    console.log(`[mock-429] limiting: ${n === null ? "always" : `next ${n}`} request(s) → 429`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ limiting: true, remaining429: remaining429 === Infinity ? "always" : remaining429 }));
    return;
  }
  if (url.pathname === "/__ctl/ok" && req.method === "POST") {
    remaining429 = 0;
    console.log("[mock-429] back to healthy");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ limiting: false }));
    return;
  }
  if (url.pathname === "/__ctl/status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ requestCount, remaining429: remaining429 === Infinity ? "always" : remaining429, keywordMode, keyword: keywordMode ? KEYWORD : null }));
    return;
  }

  // ── Chat completions ───────────────────────────────────────────────────
  if (url.pathname.endsWith("/chat/completions")) {
    requestCount += 1;
    let body = "";
    req.on("data", (c) => (body += c));
    await new Promise((resolve) => req.on("end", resolve));
    const mentionsKeyword =
      keywordMode && body.includes(KEYWORD);
    const shouldLimit = remaining429 > 0 || mentionsKeyword;
    if (remaining429 !== Infinity && remaining429 > 0) remaining429 -= 1;
    if (mentionsKeyword) console.log(`[mock-429] #${requestCount} keyword hit → 429`);

    if (shouldLimit) {
      // Alternate: plain 429 vs 429 with a Retry-After hint, so both the
      // regex-detection and hint-extraction paths get exercised.
      const withHint = requestCount % 2 === 1;
      const body = withHint
        ? { error: { message: "Too Many Requests: rate limit exceeded. Please retry after 2 seconds.", type: "rate_limit_error", code: 429 } }
        : { error: { message: "429 Too Many Requests: requests per minute quota exceeded", type: "rate_limit_error" } };
      console.log(`[mock-429] ${new Date().toISOString().slice(11, 23)} #${requestCount} → 429 (${withHint ? "with retry-after hint" : "plain"})`);
      res.writeHead(429, {
        "content-type": "application/json",
        ...(withHint ? { "retry-after": "2" } : {}),
      });
      res.end(JSON.stringify(body));
      return;
    }

    console.log(`[mock-429] #${requestCount} → 200 (streaming a short answer)`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunks = [
      { id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" } }] },
      { id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Hello from the mock model. This is a normal reply." } }] },
      { id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    let i = 0;
    const timer = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify(chunks[i])}\n\n`);
      i += 1;
    }, 30);
    return;
  }

  // ── Models list (provider health checks may call this) ─────────────────
  if (url.pathname.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: `no route: ${req.method} ${url.pathname}` } }));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[mock-429] listening on http://127.0.0.1:${port}`);
  console.log("[mock-429] control: curl -X POST localhost:" + port + "/__ctl/limit?n=3   (next 3 requests → 429)");
  console.log("[mock-429]          curl -X POST localhost:" + port + "/__ctl/ok         (back to healthy)");
  console.log("[mock-429]          curl localhost:" + port + "/__ctl/status");
});
