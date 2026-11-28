#!/usr/bin/env node
/**
 * Manual-verification mock for the llm-ratelimit-guard plugin (port 18111).
 *
 * Response pattern: `OK_COUNT` normal replies, then `LIMIT_COUNT` rate-limited
 * replies, repeating. Tune the constants below and restart the process.
 *
 * Usage:
 *   node scripts/mock-llm-18111.mjs start   # start/restart in the background (detached)
 *   node scripts/mock-llm-18111.mjs stop    # stop the background process
 *   node scripts/mock-llm-18111.mjs         # run in the foreground (debugging)
 *
 * Control endpoints:
 *   curl -s localhost:18111/__ctl/status          # {port, requestCount, next, ...}
 *   curl -s -X POST localhost:18111/__ctl/reset   # reset the counter
 *
 * Example provider config (openclaw.json):
 *   models.providers.mock18111 = {
 *     baseUrl: "http://127.0.0.1:18111/v1",
 *     apiKey: "mock-key",
 *     api: "openai-completions",
 *     models: [{ id: "mock-model", name: "Mock 18111", contextWindow: 32000, maxTokens: 4096 }]
 *   }
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// ─── Tunables ───────────────────────────────────────────────────────────
const PORT = 18111;
const OK_COUNT = 3; // consecutive normal replies
const LIMIT_COUNT = 3; // consecutive rate-limited replies
const LIMIT_MESSAGE = "API rate limit reached";
// ───────────────────────────────────────────────────────────────────────

const CYCLE = OK_COUNT + LIMIT_COUNT;
const SCRIPT_FILE = fileURLToPath(import.meta.url);
const PID_FILE = path.join(os.tmpdir(), `mock-${PORT}.pid`);
const LOG_FILE = path.join(os.tmpdir(), `mock-${PORT}.log`);

let requestCount = 0;

const helloText = () => `Hello from the mock server on port ${PORT}. This is call #${requestCount}.`;
const slot = () => (requestCount - 1) % CYCLE;
const isLimited = () => slot() >= OK_COUNT;

function sseChunks(content) {
  return [
    { id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" } }] },
    { id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content } }] },
    { id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    {
      id: "chatcmpl-mock",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 8, completion_tokens: 16, total_tokens: 24 },
    },
  ];
}

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

    // ── Control plane ────────────────────────────────────────────────────
    if (url.pathname === "/__ctl/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          port: PORT,
          requestCount,
          okCount: OK_COUNT,
          limitCount: LIMIT_COUNT,
          cycle: `${OK_COUNT}x200,${LIMIT_COUNT}x429`,
          next: isLimited() ? "429" : "200",
        }),
      );
      return;
    }
    if (url.pathname === "/__ctl/reset" && req.method === "POST") {
      requestCount = 0;
      console.log(`[mock-${PORT}] cycle reset`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ port: PORT, requestCount }));
      return;
    }

    // ── Models list ──────────────────────────────────────────────────────
    if (url.pathname.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
      return;
    }

    // ── Chat completions ─────────────────────────────────────────────────
    if (url.pathname.endsWith("/chat/completions")) {
      requestCount += 1;
      let raw = "";
      req.on("data", (c) => (raw += c));
      await new Promise((resolve) => req.on("end", resolve));

      let wantStream = true;
      try {
        wantStream = JSON.parse(raw || "{}").stream !== false;
      } catch {
        // ignore malformed body, default to streaming
      }

      if (isLimited()) {
        console.log(`[mock-${PORT}] #${requestCount} -> 429 "${LIMIT_MESSAGE}"`);
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
        res.end(
          JSON.stringify({
            error: {
              message: LIMIT_MESSAGE,
              type: "rate_limit_error",
              code: 429,
            },
          }),
        );
        return;
      }

      const content = helloText();
      console.log(`[mock-${PORT}] #${requestCount} -> 200 "${content}"`);

      if (!wantStream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion",
            model: "mock-model",
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 8, completion_tokens: 16, total_tokens: 24 },
          }),
        );
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunks = sseChunks(content);
      let i = 0;
      const timer = setInterval(() => {
        if (i >= chunks.length) {
          clearInterval(timer);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(`data: ${JSON.stringify(chunks[i])}\n\n`);
        i += 1;
      }, 30);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `no route: ${req.method} ${url.pathname}` } }));
  });
}

function serve() {
  const server = createServer();
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`[mock-${PORT}] listening on http://127.0.0.1:${PORT}`);
    console.log(`[mock-${PORT}] pattern: ${OK_COUNT} x 200, ${LIMIT_COUNT} x 429 "${LIMIT_MESSAGE}", repeat`);
    console.log(`[mock-${PORT}] status: curl -s localhost:${PORT}/__ctl/status`);
  });

  const shutdown = () => {
    server.close(() => {
      removePidIfOurs();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// ─── Background process control ────────────────────────────────────────
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readPid() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function removePidIfOurs() {
  const pid = readPid();
  if (pid === process.pid) {
    try {
      fs.unlinkSync(PID_FILE);
    } catch {
      /* ignore */
    }
  }
}

async function stopService({ quiet = false } = {}) {
  const pid = readPid();
  if (!pid || !isRunning(pid)) {
    try {
      fs.unlinkSync(PID_FILE);
    } catch {
      /* ignore */
    }
    if (!quiet) console.log(`[mock-${PORT}] not running`);
    return;
  }

  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50 && isRunning(pid); i += 1) await sleep(100);
  if (isRunning(pid)) process.kill(pid, "SIGKILL");
  try {
    fs.unlinkSync(PID_FILE);
  } catch {
    /* ignore */
  }
  if (!quiet) console.log(`[mock-${PORT}] stopped (pid ${pid})`);
}

async function startService() {
  await stopService({ quiet: true });

  const logFd = fs.openSync(LOG_FILE, "a");
  const child = spawn(process.execPath, [SCRIPT_FILE], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, MOCK_DAEMON: "1" },
  });
  child.unref();
  fs.closeSync(logFd);
  fs.writeFileSync(PID_FILE, String(child.pid));

  await sleep(600);
  if (!isRunning(child.pid)) {
    console.error(`[mock-${PORT}] failed to start, see ${LOG_FILE}`);
    process.exit(1);
  }

  console.log(`[mock-${PORT}] started (pid ${child.pid})`);
  console.log(`[mock-${PORT}] pattern: ${OK_COUNT} x 200, ${LIMIT_COUNT} x 429 "${LIMIT_MESSAGE}", repeat`);
  console.log(`[mock-${PORT}] log: ${LOG_FILE}  pidfile: ${PID_FILE}`);
}

const command = process.argv[2];
if (command === "start") {
  await startService();
} else if (command === "stop") {
  await stopService();
} else {
  serve();
}
