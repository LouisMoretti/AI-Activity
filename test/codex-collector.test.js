// Runs the Codex collector (collectors/codex.py) through the hook
// commands printed in README.md (the platform-specific ones), against a real
// server, with fake rollouts in a temporary HOME.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { startServer, req, newDevice, asNewClient, isLocked, processesGone, PYTHON, tempHome, targetOffsets, recordingServer } from "./helpers.js";

const WINDOWS = process.platform === "win32";
const README = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const hooks = JSON.parse(README.match(WINDOWS
  ? /`%USERPROFILE%\\\.codex\\hooks\.json`:\n\n```json\n([\s\S]*?)\n```/
  : /`~\/\.codex\/hooks\.json`:\n\n```json\n([\s\S]*?)\n```/)[1]);
const SCRIPT = fs.readFileSync(new URL("../collectors/codex.py", import.meta.url), "utf8");
// The README's Windows commands name C:\Users\<user>: run them on this test's copy instead.
const WINDOWS_PREFIX = '& python "C:\\Users\\<user>\\.codex\\ai-activity-codex.py"';

test("Windows README hook commands preserve PowerShell invocation and JSON escaping", () => {
  const windowsHooks = JSON.parse(README.match(/`%USERPROFILE%\\\.codex\\hooks\.json`:\n\n```json\n([\s\S]*?)\n```/)[1]);
  for (const event of ["UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]) {
    assert.equal(windowsHooks.hooks[event][0].hooks[0].command, `${WINDOWS_PREFIX} --hook`);
    assert.equal(windowsHooks.hooks[event][0].hooks[0].timeout, event === "SessionEnd" ? 3 : 10);
  }
  const example = JSON.parse(README.match(/command for each of the four hooks:\n\n```json\n([\s\S]*?)\n```/)[1]);
  assert.equal(example.command,
    '& "C:\\Program Files\\Python312\\python.exe" "C:\\Users\\<user>\\.codex\\ai-activity-codex.py" --hook');
});

// Recent times: a quota window is only kept if it resets within its length of the measurement.
const START = Date.now() - 3600 * 1000;
let seq = 0;
const stamp = () => new Date(START + 1000 * seq++).toISOString();
const line = (type, payload) => JSON.stringify({ timestamp: stamp(), type, payload });
const usage = (input, cached, output) =>
  ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
const NOW = () => Math.floor(Date.now() / 1000);
const limits = (five) => ({
  limit_id: "codex", primary: { used_percent: five, window_minutes: 300, resets_at: NOW() + 3600 },
  secondary: { used_percent: 40, window_minutes: 10080, resets_at: NOW() + 86400 }, plan_type: "plus",
});
const tokenCount = (last, total, five) => line("event_msg", {
  type: "token_count", rate_limits: limits(five),
  info: { last_token_usage: last, total_token_usage: { ...last, total_tokens: total }, model_context_window: 200000 },
});
/** One response in a current rollout: token_usage_record, then its token_count. */
function response(id, session, u, total, five = 10) {
  return [
    line("token_usage_record", { thread_id: session, session_id: session, turn_id: "turn-1", response_id: id, usage: u,
      thread_token_usage: { ...u, total_tokens: total } }),
    tokenCount(u, total, five),
  ].join("\n") + "\n";
}
const secret = () => line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "secret prompt" }] }) + "\n";

/** Run a shell command (in its own process group, but on Windows); resolves with its stdout. */
function run(cmd, env, event = "Stop") {
  return new Promise((resolve, reject) => {
    const p = WINDOWS
      ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd],
        { env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] })
      : spawn("sh", ["-c", cmd], { env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stdin.on("error", () => {}); // the hook may exit before reading its input (EPIPE)
    p.stdin.end(JSON.stringify({ session_id: "s", hook_event_name: event, turn_id: "t" }));
    p.on("error", reject);
    p.on("exit", (code) => {
      if (code !== 0) reject(new Error(`hook command exited with code ${code}`));
      else resolve(out);
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(100);
  }
}

describe("Codex collector (hooks from README.md)", () => {
  let srv, key, home, env, current, legacy, hookCommand, submitCommand, toolCommand, endCommand;
  const S1 = "01a0b861-4cf4-7f10-8e5b-8d110992ee04";
  const S0 = "019e0073-fee0-7000-8000-000000000000";
  const summary = async () => (await req(srv.base, "GET", "/api/u/admin/summary?tool=codex", { headers: asNewClient() })).json.total;
  const install = (server, k = key, script = SCRIPT) => fs.writeFileSync(path.join(home, ".codex", "ai-activity-codex.py"),
    script.replace("<server>", server).replace("<device key>", k));
  const cacheFile = () => path.join(home, ".cache", "ai-activity", "codex.json");
  /** The offsets of the test server and key, and the whole file. */
  const state = () => targetOffsets(cacheFile(), srv.base, key) ?? {};
  const saved = () => fs.readFileSync(cacheFile(), "utf8");

  /**
   * Collectors run detached (setsid -f), so a hook's command returns before
   * its upload ends. Wait until no run is left: one still going would
   * otherwise read what the next test appends and move its offsets. The
   * script path (in this test's HOME) is on its command line from the fork
   * on, before python even starts, while a lock is only taken later.
   */
  async function collectorsDone() {
    assert.ok(await processesGone(home), "a detached collector from an earlier run is still running");
  }

  before(async () => {
    srv = await startServer();
    key = (await newDevice(srv.base, "codex-collector")).key;
    home = tempHome(WINDOWS ? "ai-activity codex-" : "ai-activity-codex-");
    const { AI_ACTIVITY_URL, AI_ACTIVITY_KEY, ...inherited } = process.env; // the installed copy says where
    // POSIX TZ (Windows reads it too): UTC+5:30, no tz database needed.
    env = { ...inherited, HOME: home, USERPROFILE: home, CODEX_HOME: "", TZ: "IST-5:30" };
    const command = (event) => {
      const c = hooks.hooks[event][0].hooks[0].command;
      if (process.platform === "darwin") return "python3 ~/.codex/ai-activity-codex.py --hook";
      if (!WINDOWS) return c;
      assert.ok(c.startsWith(WINDOWS_PREFIX));
      return c.replace(WINDOWS_PREFIX, `& "${PYTHON}" "${path.join(home, ".codex", "ai-activity-codex.py")}"`);
    };
    [hookCommand, submitCommand, toolCommand, endCommand] =
      ["Stop", "UserPromptSubmit", "PostToolUse", "SessionEnd"].map(command);
    const day = path.join(home, ".codex", "sessions", "2026", "09", "20");
    fs.mkdirSync(day, { recursive: true });
    fs.mkdirSync(path.join(home, ".codex", "archived_sessions"), { recursive: true });
    current = path.join(day, `rollout-2026-09-20T10-00-00-${S1}.jsonl`);
    fs.writeFileSync(current, [
      line("session_meta", { id: S1, session_id: S1, originator: "Codex Desktop", cli_version: "0.153.4" }),
      line("turn_context", { turn_id: "turn-1", model: "gpt-6-astra" }),
    ].join("\n") + "\n" + secret() +
      response("resp_1", S1, usage(1000, 800, 50), 1050) +
      tokenCount(usage(1000, 800, 50), 1050, 10) + "\n" + // repeated token_count: not a response
      response("resp_2", S1, usage(2000, 1500, 100), 3150, 12) +
      "{broken\n" +
      line("token_usage_record", { session_id: S1, response_id: "resp_half" })); // still being written
    // Written before Codex had token_usage_record: token_count only, sometimes repeated.
    legacy = path.join(home, ".codex", "archived_sessions", `rollout-2026-05-07T05-21-02-${S0}.jsonl`);
    fs.writeFileSync(legacy, [
      line("session_meta", { id: S0, originator: "codex_vscode", cli_version: "0.128.0" }),
      line("turn_context", { model: "gpt-5.5" }),
      line("event_msg", { type: "token_count", info: null, rate_limits: limits(1) }),
      tokenCount(usage(500, 0, 20), 520, 2),
      tokenCount(usage(500, 0, 20), 520, 2),
      tokenCount(usage(700, 500, 30), 1250, 3),
    ].join("\n") + "\n");
  });
  after(async () => {
    try {
      await collectorsDone();
    } finally {
      // Clean up even if a collector is stuck, so its failure is the one reported.
      await srv.stop();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  // A detached upload ends after its hook command returned: never let one
  // read what the next test appends.
  beforeEach(() => collectorsDone());

  test("first run sends every response once, detached, and answers the hook at once", async () => {
    install(srv.base);
    const out = await run(hookCommand, env);
    assert.deepEqual(JSON.parse(out), {}, "the hook prints valid JSON for Codex");
    assert.ok(await waitFor(async () => (await summary()).events === 4), "4 responses stored");
    const t = await summary();
    assert.equal(t.tokens, 1050 + 2100 + 520 + 730);
    assert.deepEqual(t.by_model.map((x) => x.name).sort(), ["gpt-5.5", "gpt-6-astra"]);
    const q = (await req(srv.base, "GET", "/api/u/admin/quotas")).json.quotas.filter((x) => x.tool === "codex");
    assert.deepEqual(q.map((x) => [x.limit_type, x.used_pct]), [["five_hour", 12], ["seven_day", 40]]);
    const s = (await req(srv.base, "GET", "/api/u/admin/sessions?tool=codex")).json.sessions.find((x) => x.session_id === S1);
    assert.equal(s.context_used_pct, 1.1); // the last request: 2100 of 200000 tokens
    assert.equal(s.model, "gpt-6-astra");
    // Each entry carries the device's UTC offset at that time, in minutes.
    const db = new Database(srv.dbPath, { readonly: true });
    const utcOffsets = db.prepare("SELECT DISTINCT utc_offset_min AS o FROM usage_events").all().map((r) => r.o);
    db.close();
    assert.deepEqual(utcOffsets, [330]);
    // The offset stops before the half-written line. It is saved after the
    // server answered, so the events can show up first (and the state file
    // may not exist yet).
    const complete = fs.readFileSync(current).lastIndexOf(10) + 1;
    assert.ok(await waitFor(() => fs.existsSync(cacheFile()) && state()[current]?.[0] === complete), "the offset stops before the half-written line");
  });

  test("later runs send only what was added", async () => {
    const before = await summary();
    await run(hookCommand, env);
    // A no-op run saves nothing, so there is no state to wait for: wait
    // until it is gone, then the unchanged totals mean something.
    await collectorsDone();
    assert.equal((await summary()).tokens, before.tokens);
    fs.appendFileSync(current, "\n" + secret().repeat(500) + response("resp_3", S1, usage(3000, 2900, 10), 6160));
    await run(hookCommand, env);
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    assert.equal((await summary()).tokens - before.tokens, 3010);
    // The detached collector saves its offsets after the server answered.
    assert.ok(await waitFor(() => state()[current]?.[0] === fs.statSync(current).size), "the offset moves past resp_3");
  });

  test("nothing is lost while the server is down", async () => {
    const before = await summary();
    const file = saved();
    fs.appendFileSync(current, response("resp_4", S1, usage(100, 0, 5), 6265));
    install("http://127.0.0.1:9");
    try {
      await run(hookCommand, env);
      // The failed run saves nothing: wait until it is gone, then the
      // unchanged state means something.
      await collectorsDone();
      assert.equal(saved(), file);
    } finally {
      install(srv.base); // a failure here must not leave the next tests on a dead server
    }
    // Two runs at once: the second waits for the lock, nothing is sent twice.
    await Promise.all([run(hookCommand, env), run(hookCommand, env)]);
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    // The events show up before the detached uploads saved their offsets.
    await collectorsDone();
    assert.equal((await summary()).tokens - before.tokens, 105);
  });

  test("a redirect cannot forward the device bearer key", async () => {
    const before = await summary();
    const file = saved();
    fs.appendFileSync(current, response("resp_redirect", S1, usage(20, 0, 2), 6287));
    let received = 0;
    const destination = http.createServer((request, response) => {
      if (request.url === "/api/ingest/codex" && request.headers.authorization === `Bearer ${key}`) received++;
      response.end("{}");
    });
    await new Promise((resolve) => destination.listen(0, "127.0.0.1", resolve));
    let redirectStatus = 302;
    const source = http.createServer((request, response) => {
      response.writeHead(redirectStatus, { Location: `http://127.0.0.1:${destination.address().port}/api/ingest/codex` });
      response.end();
    });
    await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
    try {
      install(`http://127.0.0.1:${source.address().port}`);
      for (redirectStatus of [301, 302, 303, 307, 308]) {
        await run(hookCommand, env);
        await collectorsDone();
        assert.equal(received, 0, `${redirectStatus} must not forward the key`);
        assert.equal(saved(), file, `${redirectStatus} must not advance offsets`);
      }
    } finally {
      install(srv.base);
      await new Promise((resolve) => source.close(resolve));
      await new Promise((resolve) => destination.close(resolve));
    }
    await run(hookCommand, env);
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
  });

  test("a line with an unreadable timestamp is skipped, not retried forever", async () => {
    const before = await summary();
    const bad = JSON.stringify({ timestamp: "not a date", type: "token_usage_record",
      payload: { session_id: S1, response_id: "resp_bad", usage: usage(9, 0, 9) } });
    fs.appendFileSync(current, bad + "\n" + response("resp_5", S1, usage(200, 100, 7), 6472));
    await run(hookCommand, env);
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    assert.equal((await summary()).tokens - before.tokens, 207);
    // The detached collector saves its offsets after the server answered.
    assert.ok(await waitFor(() => state()[current]?.[0] === fs.statSync(current).size), "the offset moves past the bad line");
  });

  test("a run cut short keeps the files already sent", async () => {
    const before = await summary();
    const day = path.join(home, ".codex", "sessions", "2026", "09", "21");
    fs.mkdirSync(day, { recursive: true });
    const good = path.join(day, "rollout-2026-09-21T10-00-00-good.jsonl");
    const rejected = path.join(day, "rollout-2026-09-21T11-00-00-rejected.jsonl");
    fs.writeFileSync(good, line("session_meta", { id: "s-good" }) + "\n" + response("resp_6", "s-good", usage(40, 0, 2), 42));
    // A session id past the 256 KB body limit: the server answers 413 for this file.
    const huge = "x".repeat(300 * 1024);
    fs.writeFileSync(rejected, line("session_meta", { id: huge }) + "\n" + response("resp_7", huge, usage(1, 0, 1), 2));
    await run(hookCommand, env);
    assert.ok(await waitFor(() => fs.existsSync(path.join(home, ".cache")) && state()[good]), "the accepted file is saved");
    assert.equal(state()[good][0], fs.statSync(good).size);
    assert.equal(state()[rejected], undefined, "the rejected file is retried next run");
    assert.equal((await summary()).tokens - before.tokens, 42);
    fs.rmSync(rejected);
  });

  test("no prompt text is sent", () => {
    // The collector only builds messages from token records; nothing else is read into a payload.
    assert.ok(!/content|last_agent_message|text/.test(SCRIPT.match(/messages\.append\(\{[\s\S]*?\}\)/g).join("")));
  });

  test("a limit snapshot without token counts is still posted", async () => {
    // A failed turn records its quota with no usage: the exhausted window's
    // final value must reach the server even though no message is stored.
    const before = await summary();
    fs.appendFileSync(current, line("event_msg", { type: "rate_limits", rate_limits: limits(100) }) + "\n");
    await run(hookCommand, env);
    const quotas = async () => (await req(srv.base, "GET", "/api/u/admin/quotas")).json.quotas.filter((x) => x.tool === "codex");
    assert.ok(await waitFor(async () =>
      (await quotas()).some((x) => x.limit_type === "five_hour" && x.used_pct === 100)));
    assert.deepEqual((await quotas()).map((x) => [x.limit_type, x.used_pct]),
      [["five_hour", 100], ["seven_day", 40]]);
    assert.equal((await summary()).events, before.events, "no usage stored from a snapshot-only run");
  });

  test("the UserPromptSubmit backstop runs the same script and answers the hook", async () => {
    const before = await summary();
    const out = await run(submitCommand, env);
    assert.deepEqual(JSON.parse(out), {}, "the hook prints valid JSON for Codex");
    // A no-op run saves nothing, so there is no state to wait for.
    await collectorsDone();
    assert.equal((await summary()).tokens, before.tokens, "nothing new: the run is a no-op");
  });

  test("SessionEnd sends rollout lines left after the final turn", async () => {
    const before = await summary();
    fs.appendFileSync(current, response("resp_session_end", S1, usage(30, 0, 5), 6807));
    const out = await run(endCommand, env, "SessionEnd");
    assert.deepEqual(JSON.parse(out), {}, "the hook prints valid JSON for Codex");
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    assert.equal((await summary()).tokens - before.tokens, 35);
  });

  test("Fast mode and the model provider (thread settings) go with each response, for its price", async () => {
    const before = await summary();
    const settings = (over) => line("event_msg", { type: "thread_settings_applied", thread_id: S1,
      thread_settings: { model: "gpt-6-sol", model_provider_id: "openai", service_tier: "priority", cwd: "/secret/path", ...over } }) + "\n";
    fs.appendFileSync(current, settings() + response("resp_fast", S1, usage(400, 0, 10), 7300) +
      settings({ model_provider_id: "ollama", service_tier: "default" }) + response("resp_local", S1, usage(400, 0, 10), 7710) +
      // Fast mode turned off: settings without a tier are standard again.
      settings({ service_tier: undefined }) + response("resp_std", S1, usage(400, 0, 10), 8120));
    await run(hookCommand, env);
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 3));
    const db = new Database(srv.dbPath, { readonly: true });
    const rows = db.prepare("SELECT event_id, model, service_tier FROM usage_events WHERE event_id IN ('resp_fast', 'resp_local', 'resp_std') ORDER BY event_id").all();
    db.close();
    assert.deepEqual(rows, [
      { event_id: "resp_fast", model: "gpt-6-sol", service_tier: "priority" },
      // Another provider's model is never priced as OpenAI's.
      { event_id: "resp_local", model: "ollama/gpt-6-sol", service_tier: "default" },
      { event_id: "resp_std", model: "gpt-6-sol", service_tier: null },
    ]);
    // GPT-6 Sol Fast: 400 input at $4, 10 output at $20 (the other provider's tokens unpriced).
    const value = (await summary()).value;
    assert.ok(value.unpriced_tokens >= 410);
    // Fast then standard: 400 input at $4 then $2, 10 output at $20 then $10.
    assert.ok(Math.abs((value.usd ?? 0) - (before.value.usd ?? 0) - (400 * 6 + 10 * 30) / 1e6) < 1e-9, String(value.usd));
  });

  test("the session's provider (session_meta) applies without thread settings, and when they name none", async () => {
    const before = await summary();
    const S2 = "01a0b861-4cf4-7f10-8e5b-8d110992ee77";
    const file = path.join(home, ".codex", "sessions", "2026", "09", "20", `rollout-2026-09-20T11-00-00-${S2}.jsonl`);
    fs.writeFileSync(file, [
      line("session_meta", { id: S2, session_id: S2, originator: "codex_cli_rs", cli_version: "0.120.0", model_provider: "azure" }),
      line("turn_context", { turn_id: "turn-1", model: "gpt-5" }),
    ].join("\n") + "\n" + response("resp_azure", S2, usage(400, 0, 10), 410) +
      line("event_msg", { type: "thread_settings_applied", thread_id: S2, thread_settings: { model: "gpt-5", service_tier: "default" } }) + "\n" +
      response("resp_azure_2", S2, usage(400, 0, 10), 820));
    await run(hookCommand, env);
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 2));
    const db = new Database(srv.dbPath, { readonly: true });
    const models = db.prepare("SELECT model FROM usage_events WHERE event_id IN ('resp_azure', 'resp_azure_2')").all().map((r) => r.model);
    db.close();
    // Never priced at OpenAI's gpt-5 rate.
    assert.deepEqual(models, ["azure/gpt-5", "azure/gpt-5"]);
  });

  test("a legacy rollout (token_count only) keeps its session's provider across incremental reads (#279)", async () => {
    const before = await summary();
    const S3 = "01a0b861-4cf4-7f10-8e5b-8d110992ee79";
    const file = path.join(home, ".codex", "archived_sessions", `rollout-2026-09-01T00-00-00-${S3}.jsonl`);
    // The first read only sees the session's start…
    fs.writeFileSync(file, [
      line("session_meta", { id: S3, model_provider: "azure" }),
      line("turn_context", { model: "gpt-5.4" }),
    ].join("\n") + "\n");
    await run(hookCommand, env);
    await collectorsDone();
    // …the next one its usage, read from the saved offset.
    fs.appendFileSync(file, tokenCount(usage(1000000, 0, 0), 1000000, 2) + "\n");
    await run(hookCommand, env);
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    const db = new Database(srv.dbPath, { readonly: true });
    const row = db.prepare("SELECT model FROM usage_events WHERE event_id = ?").get(`tc_${S3}_1000000`);
    db.close();
    assert.deepEqual(row, { model: "azure/gpt-5.4" });
    // Unpriced without a rate of Azure's (no LiteLLM list in tests), never OpenAI's $5.
    const value = (await summary()).value;
    assert.equal((value.usd ?? 0) - (before.value.usd ?? 0), 0);
    assert.equal(value.unpriced_tokens - before.value.unpriced_tokens, 1000000);
  });

  test("the PostToolUse hook sends a turn's usage while it runs", async () => {
    const before = await summary();
    fs.appendFileSync(current, response("resp_8", S1, usage(300, 200, 4), 6776));
    const out = await run(toolCommand, env);
    assert.deepEqual(JSON.parse(out), {}, "the hook prints valid JSON for Codex");
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    assert.equal((await summary()).tokens - before.tokens, 304);
  });

  test("--hook (the macOS and Windows command) answers at once and uploads detached", async () => {
    const before = await summary();
    fs.appendFileSync(current, response("resp_10", S1, usage(20, 0, 2), 6849));
    const out = await run(`${WINDOWS ? "& " : ""}"${PYTHON}" "${path.join(home, ".codex", "ai-activity-codex.py")}" --hook`, env);
    assert.deepEqual(JSON.parse(out), {}, "the hook prints valid JSON for Codex");
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    assert.equal((await summary()).tokens - before.tokens, 22);
  });

  test("while a run is busy, one more waits and the others stop at once", async () => {
    const cache = path.join(home, ".cache", "ai-activity");
    // Stands for an active run: holds the collection lock (the collector's own kind).
    const holder = spawn(PYTHON, ["-c", WINDOWS
      ? "import msvcrt, os, sys, time\nf = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT)\nmsvcrt.locking(f, msvcrt.LK_NBLCK, 1)\nprint('locked', flush=True)\ntime.sleep(60)"
      : "import fcntl, sys, time\nf = open(sys.argv[1], 'w')\nfcntl.flock(f, fcntl.LOCK_EX)\nprint('locked', flush=True)\ntime.sleep(60)",
      path.join(cache, "codex.lock")], { stdio: ["ignore", "pipe", "ignore"] });
    const collector = path.join(home, ".codex", "ai-activity-codex.py");
    const start = () => {
      const p = spawn(PYTHON, [collector], { env, stdio: "ignore" });
      return { p, exited: new Promise((r) => p.on("exit", (code) => r(code))) };
    };
    try {
      await new Promise((r) => holder.stdout.once("data", r));
      const before = await summary();
      fs.appendFileSync(current, response("resp_9", S1, usage(50, 0, 1), 6827));
      const waiter = start();
      assert.ok(await waitFor(() => isLocked(path.join(cache, "codex-waiter.lock"))), "the first run waits");
      const others = [start(), start(), start()];
      const codes = await Promise.race([Promise.all(others.map((o) => o.exited)), sleep(10000).then(() => "still running")]);
      assert.deepEqual(codes, [0, 0, 0], "the other runs stop at once");
      assert.equal(waiter.p.exitCode, null, "the waiting run is still there");
      assert.equal((await summary()).events, before.events, "nothing sent while the lock is held");
      holder.kill();
      assert.equal(await waiter.exited, 0);
      assert.equal((await summary()).tokens - before.tokens, 51, "the waiting run sends what was added");
    } finally {
      holder.kill();
    }
  });

  test("offsets are kept per server and key: a new one gets the whole history, an earlier one resumes", async () => {
    const rec = await recordingServer();
    const refresh = async (base, k) => {
      install(base, k);
      await run(hookCommand, env);
      await collectorsDone();
      return new Set(rec.take().map((m) => m.response_id ?? m.event_id));
    };
    try {
      const all = await refresh(rec.base);
      assert.ok(all.has("resp_1") && all.has("resp_9") && [...all].some((id) => id.startsWith("tc_")), "a new server gets the whole history");
      assert.equal((await refresh(rec.base)).size, 0, "an unchanged target sends nothing again");
      assert.deepEqual(await refresh(rec.base, "ak_other"), all, "a new key gets the whole history");
      assert.equal((await refresh(rec.base)).size, 0, "switching back resumes where it was");
      assert.ok(!saved().includes(key) && !saved().includes("ak_other"), "never the key");
      // Offsets from before targets belong to an unknown server: all is sent again.
      fs.writeFileSync(cacheFile(), JSON.stringify(state()));
      assert.deepEqual(await refresh(rec.base), all, "the old shape is dropped");
      assert.deepEqual(Object.keys(JSON.parse(saved())), ["targets"]);
    } finally {
      install(srv.base);
      await rec.close();
    }
  });

  test("a rollout read in small pieces gives the same messages, quotas, context and offsets", async () => {
    // A long session is read CHUNK bytes at a time (whole lines): with a tiny
    // chunk every line (and the broken and unfinished ones) crosses a piece.
    const small = SCRIPT.replace("CHUNK = 8 << 20", "CHUNK = 97");
    assert.notEqual(small, SCRIPT);
    const rec = await recordingServer();
    const everything = async (script) => {
      fs.rmSync(cacheFile(), { force: true });
      install(rec.base, key, script);
      await run(hookCommand, env);
      await collectorsDone();
      return { batches: rec.batches.splice(0), offsets: targetOffsets(cacheFile(), rec.base, key) };
    };
    try {
      const whole = await everything(SCRIPT);
      const pieces = await everything(small);
      assert.ok(whole.batches.length >= 2 && whole.batches.some((b) => b.messages.length));
      assert.deepEqual(pieces, whole);
    } finally {
      install(srv.base);
      await rec.close();
    }
  });
});
