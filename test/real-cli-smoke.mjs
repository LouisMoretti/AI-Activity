// Run only by the path-filtered, manually runnable CLI smoke workflow.
// Real tool binaries talk to a deterministic local model API;
// the one-command installer must make their native hooks upload the usage.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { startServer, newDevice, req, processesGone, targetOffsets, tempHome } from "./helpers.js";
import { asksFolderTrust, runtimeEnv, trustedProjects } from "./cli-env.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const require = createRequire(import.meta.url);
async function waitFor(check, ms = 30000) {
  const end = Date.now() + ms;
  do {
    if (await check()) return true;
    await sleep(100);
  } while (Date.now() < end);
  return false;
}

function run(bin, args, env, { cwd, input = "", timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const nodeScript = bin.endsWith(".js");
    const child = spawn(nodeScript ? process.execPath : bin, nodeScript ? [bin, ...args] : args,
      { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let output = "";
    child.stdout.on("data", (part) => { output += part; });
    child.stderr.on("data", (part) => { output += part; });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, output });
    };
    const timer = setTimeout(() => {
      child.kill();
      output += `\n[killed: still running after ${timeout} ms]`;
      finish(null);
    }, timeout);
    child.on("error", (error) => { if (!done) { done = true; clearTimeout(timer); reject(error); } });
    child.on("close", finish);
  });
}

// With a plugin in ~/.config/opencode/plugins, OpenCode 1 installs
// @opencode-ai/plugin there before it loads any plugin, through its own
// embedded npm. Since December 2026 that download stalls for about two
// minutes (CI runners and locally), longer than the chat's timeout, so the
// model is never called. Install the same exact version with the runner's npm
// first (seconds, cached): OpenCode finds it and goes straight on to load the
// real plugin, which is what this test checks.
async function preinstallOpenCodePluginApi(cli, env, configDir) {
  let version = process.env.OPENCODE_CLI_VERSION;
  if (!version) version = ((await run(cli, ["--version"], env)).output.match(/\d+\.\d+\.\d+\S*/) || [])[0];
  assert.match(version || "", /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, "OpenCode CLI version for @opencode-ai/plugin");
  fs.writeFileSync(path.join(configDir, "package.json"),
    JSON.stringify({ dependencies: { "@opencode-ai/plugin": version } }, null, 2) + "\n");
  // The caller's environment (not the isolated home) keeps npm's cache warm.
  const npm = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"],
    { cwd: configDir, encoding: "utf8", timeout: 120000, shell: process.platform === "win32", windowsHide: true });
  assert.equal(npm.status, 0, `npm install @opencode-ai/plugin@${version}: ${npm.error || ""}${npm.stdout}${npm.stderr}`);
}

function interactiveClaudeUnix(cli, env, cwd, uploaded) {
  return new Promise((resolve, reject) => {
    const quoted = "'" + cli.replaceAll("'", "'\\''") + "'";
    const child = spawn("script", ["-q", "-e", "-c",
      `${quoted} --model claude-sonnet-4-5`, "/dev/null"],
    { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let acceptedKey = false;
    let stopping = false;
    child.stdout.on("data", (part) => {
      output += part;
      if (!acceptedKey && output.includes("ANTHROPIC_API_KEY") && output.includes("recommended")) {
        acceptedKey = true;
        child.stdin.write("\x1b[A\r");
        setTimeout(() => child.stdin.write("Say hello.\r"), 1500);
      }
    });
    child.stderr.on("data", (part) => { output += part; });
    child.stdin.on("error", () => {});
    const poll = setInterval(async () => {
      try {
        if (!stopping && await uploaded()) {
          stopping = true;
          child.stdin.write("\x03");
          setTimeout(() => child.kill(), 1000);
        }
      } catch { /* surface the main assertion below */ }
    }, 500);
    const limit = setTimeout(() => child.kill(), 20000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearInterval(poll); clearTimeout(limit);
      resolve({ code, output });
    });
  });
}

function interactiveClaudePty(cli, env, cwd, uploaded, modelCalled) {
  const pty = require(path.join(process.env.CLI_ROOT, "node-pty"));
  return new Promise((resolve) => {
    const child = pty.spawn(cli, ["--model", "claude-sonnet-4-5"],
      { cwd, env, cols: 120, rows: 40,
        ...(process.platform === "win32" ? { useConptyDll: true } : {}) });
    let output = "";
    let trusted = false;
    let acceptedKey = false;
    let ready = false;
    let stopping = false;
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearInterval(poll); clearInterval(promptRetry); clearTimeout(promptStart); clearTimeout(limit);
      resolve({ code, output });
    };
    child.onData((part) => {
      output += part;
      if (!trusted && asksFolderTrust(output)) {
        trusted = true;
        console.log("claude-code: folder trust dialog shown, answering Yes");
        setTimeout(() => child.write("\x1b[B"), 300);
        setTimeout(() => child.write("\r"), 600);
      }
      if (!acceptedKey && output.includes("ANTHROPIC_API_KEY") && output.includes("recommended")) {
        acceptedKey = true;
        child.write("\x1b[A\r");
      }
      // A cold Windows launch can redraw the terminal after accepting the
      // key. Wait for the chat screen before typing, then retry only if the
      // local model API has still received no request.
      if (acceptedKey && !ready && (process.platform === "darwin" ||
          output.includes("auto mode on") || output.includes("manual mode on"))) {
        ready = true;
        promptStart = setTimeout(() => {
          sendPrompt();
          promptRetry = setInterval(sendPrompt, 6000);
        }, 1500);
      }
    });
    const sendPrompt = () => {
      if (!stopping && !modelCalled()) child.write("Say hello.\r");
    };
    let promptStart, promptRetry;
    const poll = setInterval(async () => {
      try {
        if (!stopping && await uploaded()) {
          stopping = true;
          child.write("\x03");
          setTimeout(() => child.kill(), 1000);
        }
      } catch { /* surface the main assertion below */ }
    }, 500);
    const limit = setTimeout(() => { child.kill(); finish(null); }, 45000);
    child.onExit(({ exitCode }) => finish(exitCode));
  });
}

const interactiveClaude = process.platform === "linux" ? interactiveClaudeUnix : interactiveClaudePty;

async function localServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)) };
}

function sse(response, events) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const [event, data] of events) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  response.end();
}

/** The tool's fake model API. `beforeAnswer` runs before the first answer. */
async function modelServer(tool, beforeAnswer = async () => {}) {
  let ready;
  const calls = [];
  const srv = await localServer(async (request, response) => {
    let raw = "";
    for await (const part of request) raw += part;
    if (request.method === "HEAD" && request.url === "/api/hello") return response.writeHead(200).end();
    const url = new URL(request.url, "http://localhost");
    const expectedPath = tool === "claude-code" ? url.pathname === "/v1/messages"
      : url.pathname === "/v1/responses";
    if (request.method !== "POST" || !expectedPath) {
      return response.writeHead(404).end();
    }
    const body = JSON.parse(raw);
    assert.equal(body.model, tool === "claude-code" ? "claude-sonnet-4-5" : "gpt-test");
    calls.push(body);
    await (ready ??= beforeAnswer());
    if (tool === "claude-code") {
      const message = { id: "msg_local_smoke", type: "message", role: "assistant", content: [],
        model: "claude-sonnet-4-5", stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 0 } };
      return sse(response, [
        ["message_start", { type: "message_start", message }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello." } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 7 } }],
        ["message_stop", { type: "message_stop" }],
      ]);
    }
    const item = { id: "msg_local_smoke", type: "message", role: "assistant",
      content: [{ type: "output_text", text: "Hello.", annotations: [] }] };
    const answer = { id: "resp_local_smoke", object: "response", created_at: Math.floor(Date.now() / 1000),
      model: "gpt-test", output: [item], status: "completed",
      usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
    sse(response, [
      ["response.created", { type: "response.created", response: { ...answer, output: [], status: "in_progress" } }],
      ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } }],
      ["response.content_part.added", { type: "response.content_part.added", item_id: item.id, output_index: 0,
        content_index: 0, part: { type: "output_text", text: "", annotations: [] } }],
      ["response.output_text.delta", { type: "response.output_text.delta", item_id: item.id, output_index: 0,
        content_index: 0, delta: "Hello." }],
      ["response.output_text.done", { type: "response.output_text.done", item_id: item.id, output_index: 0,
        content_index: 0, text: "Hello." }],
      ["response.content_part.done", { type: "response.content_part.done", item_id: item.id, output_index: 0,
        content_index: 0, part: item.content[0] }],
      ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
      ["response.completed", { type: "response.completed", response: answer }],
    ]);
  });
  return { ...srv, calls };
}

async function ingestProxy(upstream, tool, key) {
  const uploads = [];
  const srv = await localServer(async (request, response) => {
    let raw = "";
    for await (const part of request) raw += part;
    const p = request.url;
    if (request.method === "POST" && p === `/api/ingest/${tool}` && raw !== "{}") {
      assert.equal(request.headers.authorization, `Bearer ${key}`);
      assert.match(request.headers["content-type"] ?? "", /^application\/json\b/i);
      const body = JSON.parse(raw);
      assert.deepEqual(body.collector.name, tool);
      uploads.push(body);
    }
    const sent = await fetch(upstream + p, { method: request.method,
      headers: { ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
        ...(request.headers["content-type"] ? { "content-type": request.headers["content-type"] } : {}) },
      body: request.method === "GET" ? undefined : raw });
    response.writeHead(sent.status, { "content-type": sent.headers.get("content-type") ?? "application/json" });
    response.end(Buffer.from(await sent.arrayBuffer()));
  });
  return { ...srv, uploads };
}

/** Removes a test's home; a process that just ended can hold it a little longer on Windows. */
async function removeHome(home) {
  for (let attempt = 1; ; attempt++) {
    try {
      return fs.rmSync(home, { recursive: true, force: true });
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 10) throw error;
      await sleep(500);
    }
  }
}

/**
 * An OpenCode 2 server that outlives the chat, like the background service
 * `opencode run` normally uses, but ended by the test. Not `run --standalone`:
 * it stops its server with the chat, on Windows at once, before the plugin
 * can start the collector (the next start sends that message).
 */
async function openCode2Server(cli, env, cwd) {
  const password = randomBytes(16).toString("hex");
  const child = spawn(cli, ["serve", "--stdio", "--port", "0"],
    { cwd, env: { ...env, OPENCODE_PASSWORD: password }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let output = "";
  let errors = "";
  let ended = false;
  child.stdout.on("data", (part) => { output += part; });
  child.stderr.on("data", (part) => { errors += part; });
  child.stdin.on("error", () => {});
  child.on("error", (error) => { errors += error; ended = true; });
  child.on("close", () => { ended = true; });
  const stop = async () => {
    child.stdin.end(); // the server ends with this pipe (--stdio)
    if (!await waitFor(() => ended, 10000)) child.kill("SIGKILL");
    await waitFor(() => ended, 5000);
  };
  await waitFor(() => ended || output.includes("\n"));
  try {
    return { url: JSON.parse(output.split("\n")[0]).url, password, stop };
  } catch {
    await stop();
    throw new Error(`OpenCode 2 server did not start: ${output}${errors}`);
  }
}

/**
 * OpenCode 2, once it chatted: its own version and tables, so this never
 * passes on version 1's, and the plugin was not refused.
 */
async function checkOpenCode2(cli, env, home, target, key) {
  assert.match((await run(cli, ["--version"], env)).output, /\bv?2\.\d+\.\d+/, "the CLI under test is OpenCode 2");
  const data = path.join(home, ".local", "share", "opencode");
  const db = new Database(path.join(data, "opencode.db"), { readonly: true });
  try {
    const answers = db.prepare("SELECT json_extract(data, '$.tokens.input') AS i, json_extract(data, '$.tokens.output') AS o " +
      "FROM session_message WHERE type = 'assistant'").all();
    assert.deepEqual(answers, [{ i: 12, o: 7 }], "OpenCode 2 stored the answer in session_message");
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'message'").get()) {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM message").get().n, 0, "nothing in version 1's table");
    }
  } finally {
    db.close();
  }
  const offsets = targetOffsets(path.join(home, ".cache", "ai-activity", "opencode.json"), target, key);
  assert.ok(Object.keys(offsets ?? {}).some((k) => k.startsWith("v2 ")), "the collector read OpenCode 2's table");
  const log = fs.readFileSync(path.join(data, "log", "opencode.log"), "utf8");
  assert.ok(!log.includes("failed to load plugin"), log.split("\n").filter((l) => l.includes("failed to load plugin")).join("\n"));
}

async function smoke(tool, cli, { v2 = false } = {}) {
  const home = tempHome(`ai-activity-real-${tool}-`);
  const work = path.join(home, "work");
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(home, ".codex"));
  if (process.platform === "win32") {
    fs.mkdirSync(path.join(home, "AppData", "Roaming"), { recursive: true });
    fs.mkdirSync(path.join(home, "AppData", "Local"), { recursive: true });
  }
  if (tool === "claude-code") fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, lastOnboardingVersion: process.env.CLAUDE_CLI_VERSION || "2.1.353", theme: "dark",
    projects: trustedProjects(work),
  }));
  const app = await startServer();
  const key = (await newDevice(app.base, `real-${tool}`)).key;
  const ingest = await ingestProxy(app.base, tool, key);
  // OpenCode 2: the plugin also runs the collector at start. The model answers
  // only once that run ended, with nothing to send: the upload can then only
  // come from the run the plugin starts at the end of the turn.
  const model = await modelServer(tool, v2 ? async () => {
    assert.ok(await waitFor(() => fs.existsSync(path.join(home, ".cache", "ai-activity", "opencode.lock"))),
      "the plugin ran the collector when OpenCode started");
    assert.ok(await processesGone(home), "the start's collector run ended");
    assert.equal(ingest.uploads.length, 0, "nothing to send before the first answer");
  } : undefined);
  const env = { ...runtimeEnv(), HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex"),
    ...(process.platform === "win32" ? { APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local") } : {}),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    AI_ACTIVITY_URL: ingest.base, AI_ACTIVITY_KEY: key, AI_ACTIVITY_TOOLS: tool,
    ANTHROPIC_BASE_URL: model.base, ANTHROPIC_API_KEY: "local-test-key",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1",
    MOCK_API_KEY: "local-test-key", OPENCODE_DISABLE_AUTOUPDATE: "1" };
  let failure;
  let server;
  try {
    const install = process.platform === "win32"
      ? await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
        `irm ${app.base}/install.ps1 | iex`], env, { cwd: work })
      : await run("sh", ["-c", `curl -fsSL ${app.base}/install.sh | sh`], env, { cwd: work });
    assert.equal(install.code, 0, install.output);
    const config = path.join(home, ".codex", "config.toml");
    if (tool === "codex") {
      fs.writeFileSync(config, `model = "gpt-test"
model_provider = "mock"
[model_providers.mock]
name = "mock"
base_url = "${model.base}/v1"
wire_api = "responses"
env_key = "MOCK_API_KEY"
`);
    }
    if (tool === "opencode") {
      if (!v2) await preinstallOpenCodePluginApi(cli, env, path.join(home, ".config", "opencode"));
      fs.writeFileSync(path.join(home, ".config", "opencode", "opencode.json"), JSON.stringify({
        provider: { openai: { options: { baseURL: `${model.base}/v1`, apiKey: "local-test-key" },
          models: { "gpt-test": { name: "Local test", limit: { context: 200000, output: 4096 } } } } },
        model: "openai/gpt-test",
        // Names the session. By default each version picks a model of its own for it.
        small_model: "openai/gpt-test",
      }));
    }
    if (v2) server = await openCode2Server(cli, env, work);
    const before = Date.now();
    const summary = async () => (await req(app.base, "GET", `/api/u/admin/summary?tool=${tool}`)).json.total;
    const result = tool === "claude-code"
      ? await interactiveClaude(cli, env, work, async () => (await summary()).events === 1,
        () => model.calls.length > 0)
      : await run(cli, tool === "codex"
        ? ["exec", "--skip-git-repo-check", "--dangerously-bypass-hook-trust",
          "-m", "gpt-test", "Say hello."]
        : v2
          ? ["run", "--server", server.url, "--model", "openai/gpt-test", "--format", "json", "Say hello."]
          : ["--log-level", "DEBUG", "run", "--model", "openai/gpt-test", "--format", "json", "Say hello."],
      server ? { ...env, OPENCODE_PASSWORD: server.password } : env, { cwd: work, timeout: tool !== "opencode" ? 30000 : process.platform === "win32" ? 90000 : v2 ? 60000 : 30000 });
    if (tool === "codex") assert.equal(result.code, 0,
      `codex exec: exit ${result.code}, ${model.calls.length} model calls, ${ingest.uploads.length} uploads: ${result.output.slice(-2000)}`);
    const logDir = path.join(home, ".local", "share", "opencode", "log");
    const logs = tool === "opencode" && fs.existsSync(logDir)
      ? fs.readdirSync(logDir).sort().slice(-1).map((file) => fs.readFileSync(path.join(logDir, file), "utf8").slice(-4000)).join("\n")
      : "";
    assert.ok(model.calls.length >= 1, `CLI must use the local model API (exit ${result.code}): ` +
      `${result.output.slice(-3000)}\nOpenCode log: ${logs}`);
    assert.ok(await waitFor(async () => (await summary()).events === 1),
      `real ${tool} produced no collector upload; CLI output: ${result.output.slice(-1200)}`);
    assert.ok(await processesGone(home), `real ${tool}: collector processes still running after the upload`);
    assert.equal((await summary()).tokens, 19, `real ${tool}: stored tokens differ from the stub's 12 in + 7 out`);
    assert.ok(ingest.uploads.some((body) => body.messages?.some((message) => message.usage.input_tokens === 12 &&
      message.usage.output_tokens === 7)), `real ${tool}: no upload carried the stub's usage (12 in, 7 out)`);
    if (v2) await checkOpenCode2(cli, env, home, ingest.base, key);
    console.log(`${tool}${v2 ? " 2" : ""}: real CLI, hook, collector and ingestion passed in ${Date.now() - before} ms`);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await server?.stop();
    await processesGone(home);
    await ingest.close();
    await model.close();
    await app.stop();
    try {
      await removeHome(home);
    } catch (error) {
      // Never in place of what failed first; on its own it still fails the test.
      if (!failure) throw error;
      console.error(`${tool}: cleanup failed too: ${error.message}`);
    }
  }
}

const cliRoot = process.env.CLI_ROOT;
test("real Claude Code CLI calls the installed hook after a local chat", () =>
  smoke("claude-code", process.env.CLAUDE_CLI || (cliRoot
    ? path.join(cliRoot, "@anthropic-ai", "claude-code", "bin", "claude.exe") : "claude")));
test("real Codex CLI calls the installed hook after a local chat", () =>
  smoke("codex", process.env.CODEX_CLI || (cliRoot
    ? path.join(cliRoot, "@openai", "codex", "bin", "codex.js") : "codex")));
test("real OpenCode v1 CLI loads the installed plugin after a local chat", () =>
  smoke("opencode", process.env.OPENCODE_CLI || (cliRoot
    ? path.join(cliRoot, "opencode-ai", "bin", "opencode.exe") : "opencode")));
test("real OpenCode v2 CLI loads the installed plugin after a local chat", () =>
  smoke("opencode", process.env.OPENCODE2_CLI || (cliRoot
    ? path.join(cliRoot, "@opencode", "cli", "bin", "opencode.exe") : "opencode2"), { v2: true }));
