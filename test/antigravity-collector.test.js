// Synthetic wire fixtures for the independently observed Antigravity SQLite
// layout; runs the actual Python collector against the actual ingestion API.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import http from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import { startServer, req, newDevice, isLocked, collectorTarget, targetOffsets } from "./helpers.js";

const SCRIPT = fileURLToPath(new URL("../collectors/antigravity.py", import.meta.url));
// Absolute interpreter, so tests can run the collector with a PATH of their own.
const PYTHON = spawnSync(process.env.PYTHON || (process.platform === "win32" ? "python" : "python3"),
  ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
const PATH_KEY = Object.keys(process.env).find(k => k.toUpperCase() === "PATH") || "PATH";
const varint = (n) => {
  const out = [];
  do { out.push((n & 127) | (n >= 128 ? 128 : 0)); n = Math.floor(n / 128); } while (n);
  return Buffer.from(out);
};
const integer = (key, n) => Buffer.concat([varint(key * 8), varint(n)]);
const bytes = (key, value) => {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(key * 8 + 2), varint(b.length), b]);
};
const stamp = (when) => integer(1, when);
const WHEN = Math.floor(Date.now() / 1000) - 3600;
function generation(id, { output = 20, model = "gemini-test", when = WHEN, step = "step1", bot = "bot1",
  request = null } = {}) {
  const usage = Buffer.concat([integer(1, 10), integer(2, 100), integer(5, 500), integer(9, output),
    integer(10, 30), bytes(11, id), bytes(7, bot)]);
  return Buffer.concat([bytes(1, Buffer.concat([bytes(4, usage), ...(model ? [bytes(19, model)] : []),
    ...(when ? [bytes(9, bytes(4, stamp(when)))] : []), ...(request ? [kv20("request_id", request)] : [])])),
  bytes(4, step)]);
}
// CLI 1.2.12 (Gemini) layout verified against a local stub: usage.1 is a
// constant (ignored), usage.3 repeats total output (ignored), the response id
// is usage.7, uncached input is usage.2, cached is usage.5, thinking is
// usage.9, text is usage.10. No own timestamp: steps date the turn.
const kv20 = (key, value) => bytes(20, Buffer.concat([bytes(1, key), bytes(2, value)]));
function generation1212(id, { input = 12, output = 7, thinking = 0, cached = 0, model = "gemini-test",
  step = "step1212", request = "traj-0", useRequestId = false, badStamp = false, repeatId = false } = {}) {
  const parts = [integer(1, 1036), integer(2, input), integer(3, output + thinking), integer(10, output)];
  if (cached) parts.push(integer(5, cached));
  if (thinking) parts.push(integer(9, thinking));
  if (!useRequestId) parts.push(bytes(7, id));
  // CLI 1.2.16 and 1.5.26 repeat the response id in usage.11, the legacy id.
  if (repeatId) parts.push(bytes(11, id));
  const chat = [bytes(4, Buffer.concat(parts))];
  if (model) chat.push(bytes(19, model));
  // A sentinel variant: chat.9 present but 9.4 in a non-message form must not
  // skip the row; steps still date it.
  if (badStamp) chat.push(bytes(9, integer(4, 0)));
  if (request) {
    chat.push(kv20("trajectory_id", "traj"));
    chat.push(kv20("request_id", useRequestId ? id : request));
  }
  return Buffer.concat([bytes(1, Buffer.concat(chat)), bytes(4, step)]);
}
const steps1212 = (step, id, when = WHEN + 60) =>
  Buffer.concat([bytes(1, stamp(when)), bytes(12, step), bytes(9, bytes(7, id))]);
// Quota probing is opt-in; the developer's own environment never enables it here.
const withoutQuotaOptIn = ({ AI_ACTIVITY_ANTIGRAVITY_QUOTAS, ...rest }) => rest;
const run = (env, args = [], input = "", command = null, script = SCRIPT) => new Promise((resolve, reject) => {
  const p = spawn(command || PYTHON, command ? [] : [script, ...args],
    { env: { ...withoutQuotaOptIn(process.env), ...env }, shell: !!command, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  p.stdout.on("data", (b) => out += b); p.stderr.on("data", (b) => err += b);
  p.on("error", reject); p.on("close", (code) => resolve({ code, out, err })); p.stdin.end(input);
});

describe("Antigravity collector", () => {
  let srv, key, home, db, env;
  const summary = async () => (await req(srv.base, "GET", "/api/u/admin/summary?tool=antigravity")).json.total;
  const statePath = () => path.join(home, ".cache", "ai-activity", "antigravity.json");
  const put = (idx, blob) => db.prepare("INSERT INTO gen_metadata VALUES (?, ?) ON CONFLICT(idx) DO UPDATE SET data=excluded.data").run(idx, blob);
  before(async () => {
    srv = await startServer(); key = (await newDevice(srv.base)).key;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-antigravity-"));
    const dir = path.join(home, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(dir, { recursive: true });
    db = new Database(path.join(dir, "conversation1.db"));
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE secret_prompt(text TEXT)");
    db.prepare("INSERT INTO secret_prompt VALUES (?)").run("PRIVATE PROMPT MUST NEVER LEAVE DEVICE");
    env = { HOME: home, USERPROFILE: home, GEMINI_CLI_HOME: path.join(home, ".gemini"), AI_ACTIVITY_URL: srv.base, AI_ACTIVITY_KEY: key };
    put(1, generation("response1"));
    put(2, generation("response2", { model: null, when: null, step: "step2", bot: "bot2" }));
    db.prepare("INSERT INTO steps VALUES (1, ?)").run(Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "step2"), bytes(9, bytes(7, "bot2"))]));
  });
  after(() => { db.close(); srv.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  test("imports usage, thinking and cache once, with original timestamps and unknown model preserved", async () => {
    assert.equal((await run(env)).code, 0);
    const t = await summary(); assert.equal(t.tokens, 1320); assert.equal(t.events, 2); assert.equal(t.sessions, 1);
    const stats = (await req(srv.base, "GET", "/api/u/admin/stats?tool=antigravity&days=730")).json;
    assert.equal(stats.input_tokens, 220); assert.equal(stats.output_tokens, 100); assert.equal(stats.cache_read, 1000);
    const sessions = (await req(srv.base, "GET", "/api/u/admin/sessions?tool=antigravity")).json.sessions;
    assert.equal(sessions[0].session_id, "antigravity:conversation1"); assert.equal(sessions[0].last_seen, WHEN + 60);
    assert.equal(sessions[0].context_used_pct, null);
    const saved = fs.readFileSync(statePath(), "utf8");
    assert.ok(!saved.includes(key)); assert.ok(!saved.includes("PRIVATE PROMPT"));
    assert.equal((await run(env)).code, 0); assert.equal((await summary()).tokens, t.tokens);
    fs.unlinkSync(statePath()); assert.equal((await run(env)).code, 0); assert.equal((await summary()).events, 2);
    // Windows requires a byte-range lock; repeated runs must not append bytes.
    assert.ok(fs.statSync(path.join(home, ".cache", "ai-activity", "antigravity.lock")).size <= 1);
  });

  test("partial generations get final counts, and replay cannot double count", async () => {
    put(1, generation("response1", { output: 40 }));
    assert.equal((await run(env)).code, 0); assert.equal((await summary()).tokens, 1340);
    assert.equal((await summary()).events, 2);
  });

  test("duplicate partial/final response rows upload once and settle across batch boundaries", async () => {
    const batches = [];
    const proxy = http.createServer(async (request, response) => {
      let body = ""; for await (const b of request) body += b;
      const payload = JSON.parse(body); batches.push(payload.messages);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, messages: payload.messages.length }));
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    // The final record precedes these older partial duplicates in row order.
    for (let idx = 20; idx < 221; idx++) put(idx, generation("response1", { output: 20 }));
    const destination = { ...env, AI_ACTIVITY_URL: `http://127.0.0.1:${proxy.address().port}` };
    try {
      assert.equal((await run(destination)).code, 0);
      assert.equal(batches.length, 1); assert.equal(batches[0].length, 2);
      assert.equal(batches[0].find(e => e.response_id === "response1").usage.output_tokens, 70);
      const checkpoint = fs.readFileSync(statePath(), "utf8");
      assert.equal((await run(destination)).code, 0);
      assert.equal(batches.length, 1, "settled duplicates must not create replay traffic");
      assert.equal(fs.readFileSync(statePath(), "utf8"), checkpoint);
    } finally {
      db.prepare("DELETE FROM gen_metadata WHERE idx>=20").run();
      await new Promise(resolve => proxy.close(resolve));
    }
    assert.equal((await run(env)).code, 0); assert.equal((await summary()).tokens, 1340);
  });

  test("failed uploads retain checkpoints; next run sends backlog", async () => {
    put(3, generation("response3"));
    const prior = targetOffsets(statePath(), srv.base, key);
    const badKey = { ...env, AI_ACTIVITY_KEY: "ak_invalid" };
    assert.equal((await run(badKey)).code, 1);
    assert.deepEqual(targetOffsets(statePath(), srv.base, key), prior, "and the failure holds back its own target only");
    assert.equal((await run(env)).code, 0); assert.equal((await summary()).events, 3);
  });

  test("unknown timestamp and corrupt protobuf are skipped, never assigned import time", async () => {
    put(4, generation("response4", { when: null, step: "missing", bot: "missing" }));
    put(5, Buffer.from([10, 255]));
    const r = await run(env); assert.equal(r.code, 0); assert.match(r.err, /unavailable/);
    assert.equal((await summary()).events, 3);
    const prior = fs.readFileSync(statePath(), "utf8");
    assert.equal((await run(env)).code, 0);
    assert.equal(fs.readFileSync(statePath(), "utf8"), prior);
    put(4, generation("response4")); db.prepare("DELETE FROM gen_metadata WHERE idx=5").run();
    assert.equal((await run(env)).code, 0); assert.equal((await summary()).events, 4);
  });

  test("unsupported databases are skipped until they change instead of failing every run", async () => {
    const dir = path.join(home, ".gemini", "antigravity-cli", "conversations");
    const broken = path.join(dir, "broken.db"), layout = path.join(dir, "layout.db");
    fs.writeFileSync(broken, "not a SQLite database");
    const other = new Database(layout); other.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, other BLOB)"); other.close();
    try {
      const first = await run(env); assert.equal(first.code, 0, first.err);
      assert.equal(first.err.match(/conversation database skipped/g).length, 2);
      const again = await run(env); assert.equal(again.code, 0); assert.doesNotMatch(again.err, /unsupported/);
      fs.appendFileSync(broken, "changed");
      assert.match((await run(env)).err, /conversation database skipped/);
      assert.equal((await summary()).events, 4);
    } finally { fs.unlinkSync(broken); fs.unlinkSync(layout); }
    assert.equal((await run(env)).code, 0);
    assert.equal(Object.keys(targetOffsets(statePath(), srv.base, key).files).length, 1);
  });

  test("API separates Antigravity ids from other tools and rejects unsupported identities", async () => {
    const body = { messages: [{ response_id: "bad:id", session_id: "abc", usage: { input_tokens: 100 } }] };
    assert.equal((await req(srv.base, "POST", "/api/ingest/antigravity", { body, key })).json.messages, 0);
    const quotas = (await req(srv.base, "GET", "/api/u/admin/quotas")).json.quotas;
    assert.ok(!quotas.some(q => q.tool === "antigravity"));
  });

  test("ambiguous step matches stay unavailable instead of moving usage to the wrong date", async () => {
    put(6, generation("ambiguous1", { when: null, step: "step2", bot: "bot2" }));
    const r = await run(env); assert.equal(r.code, 0); assert.match(r.err, /unavailable/);
    assert.equal((await summary()).events, 4);
    db.prepare("DELETE FROM gen_metadata WHERE idx=6").run();
  });

  test("only allowlisted metrics cross the network; destination changes replay history", async () => {
    const bodies = [];
    const proxy = http.createServer(async (request, response) => {
      let body = ""; for await (const b of request) body += b;
      const payload = JSON.parse(body); bodies.push(payload);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, messages: payload.messages.length }));
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    try {
      assert.equal((await run({ ...env, AI_ACTIVITY_URL: `http://127.0.0.1:${proxy.address().port}` })).code, 0);
      assert.equal(bodies.flatMap(b => b.messages).length, 4);
      for (const entry of bodies.flatMap(b => b.messages)) {
        assert.deepEqual(Object.keys(entry).sort(), ["model", "occurred_at", "response_id", "session_id", "usage", "utc_offset_min"]);
        assert.deepEqual(Object.keys(entry.usage).sort(), ["cache_read_tokens", "input_tokens", "output_tokens"]);
      }
      assert.ok(!JSON.stringify(bodies).includes("PRIVATE PROMPT"));
      assert.ok(!JSON.stringify(bodies).includes(home));
      assert.equal((await run(env)).code, 0); assert.equal((await summary()).events, 4);
    } finally { await new Promise(resolve => proxy.close(resolve)); }
  });

  test("documented hooks return promptly and automatically import persisted updates", async () => {
    const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    const section = readme.split("## Send Antigravity usage from a device")[1].split("## Send Cursor")[0];
    const configs = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map(m => JSON.parse(m[1])["ai-activity"]);
    assert.equal(configs.length, 2);
    for (const config of configs) {
      assert.equal(config.enabled, true);
      assert.ok(config.PostInvocation[0].command.endsWith(" --post-invocation"));
      assert.ok(config.Stop[0].command.endsWith(" --hook"));
    }
    const windows = process.platform === "win32";
    const config = configs[windows ? 1 : 0];
    const copy = path.join(home, "collector with spaces.py"); fs.copyFileSync(SCRIPT, copy);
    const python = process.env.PYTHON || (windows ? "python" : "python3");
    const quote = s => windows ? `"${s}"` : `'${s.replaceAll("'", "'\\''")}'`;
    const prefix = windows ? 'python "C:\\Users\\<user>\\.gemini\\ai-activity-antigravity.py"' : "python3 ~/.gemini/ai-activity-antigravity.py";
    for (const [event, output] of [["PostInvocation", 60], ["Stop", 80]]) {
      const documented = config[event][0].command;
      let command;
      if (windows) {
        // Quoteless short paths (install.py short_path): [<exe>, <script>, <flag>].
        assert.ok(!documented.includes('"'), `documented hook is quoteless: ${documented}`);
        const parts = documented.split(" ");
        assert.equal(parts.length, 3, documented);
        command = `${quote(python)} ${quote(copy)} ${parts[2]}`;
      } else {
        assert.ok(documented.startsWith(prefix));
        command = documented.replace(prefix, `${quote(python)} ${quote(copy)}`);
      }
      const start = Date.now();
      const r = await run(env, [], '{"transcriptPath":"secret/path","conversationId":"conversation1"}', command);
      assert.equal(r.code, 0); assert.deepEqual(JSON.parse(r.out), event === "Stop" ? { decision: "stop" } : {});
      assert.ok(!r.out.includes("secret")); assert.ok(Date.now() - start < 2000, "hook must return before worker delay");
      // Simulate the app persisting final metadata just after the hook returns.
      put(1, generation("response1", { output }));
      // The detached worker starts after a delay: poll the stored tokens,
      // then wait until it released the collection lock (state saved), so
      // the next iteration starts clean.
      let tokens = 0;
      for (let i = 0; i < 60; i++) {
        tokens = (await summary()).tokens;
        if (tokens === 2620 + output) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      assert.equal(tokens, 2620 + output); assert.equal((await summary()).events, 4);
      const collection = path.join(home, ".cache", "ai-activity", "antigravity.lock");
      for (let i = 0; i < 150 && isLocked(collection); i++) await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(!isLocked(collection), "the detached worker released the collection lock");
    }
  });

  test("a Stop worker waits for an in-flight upload and collects the final generation without another hook", async () => {
    let release, arrived;
    const gate = new Promise(resolve => release = resolve);
    const firstRequest = new Promise(resolve => arrived = resolve);
    const batches = [];
    const proxy = http.createServer(async (request, response) => {
      let body = ""; for await (const b of request) body += b;
      const payload = JSON.parse(body); batches.push(payload.messages);
      if (batches.length === 1) { arrived(); await gate; }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, messages: payload.messages.length }));
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const destination = { ...env, AI_ACTIVITY_URL: `http://127.0.0.1:${proxy.address().port}` };
    put(1, generation("response1", { output: 100 }));
    const first = run(destination);
    try {
      await firstRequest;
      put(1, generation("response1", { output: 140 }));
      assert.equal((await run(destination, ["--hook"], "{}")).code, 0);
      // The detached Stop worker queues behind the in-flight upload: wait
      // until it holds the waiter lock, so the next assert means something.
      const waiter = path.join(home, ".cache", "ai-activity", "antigravity-waiter.lock");
      for (let i = 0; i < 150 && !isLocked(waiter); i++) await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(isLocked(waiter), "the detached Stop worker queued behind the upload");
      assert.equal(batches.length, 1);
      release(); assert.equal((await first).code, 0);
      for (let i = 0; i < 150 && batches.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(batches.length, 2);
      assert.equal(batches[1].find(e => e.response_id === "response1").usage.output_tokens, 170);
      // A final manual replay also waits for the queued worker to finish.
      assert.equal((await run(destination)).code, 0); assert.equal(batches.length, 2);
    } finally {
      release(); await first;
      await new Promise(resolve => proxy.close(resolve));
    }
  });

  test("hook bursts leave one waiter and still collect the final generation", async () => {
    let release, arrived;
    const gate = new Promise(resolve => release = resolve);
    const firstRequest = new Promise(resolve => arrived = resolve);
    const batches = [];
    const proxy = http.createServer(async (request, response) => {
      let body = ""; for await (const b of request) body += b;
      const payload = JSON.parse(body); batches.push(payload.messages);
      if (batches.length === 1) { arrived(); await gate; }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, messages: payload.messages.length }));
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const destination = { ...env, AI_ACTIVITY_URL: `http://127.0.0.1:${proxy.address().port}` };
    const script = path.join(home, "coalesced-worker.py"), scans = path.join(home, "scans.txt");
    fs.writeFileSync(script, `import importlib.util, pathlib\n` +
      `spec = importlib.util.spec_from_file_location('collector', ${JSON.stringify(SCRIPT)})\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\n` +
      `original = m.read_database\ndef scan(*args):\n with pathlib.Path(${JSON.stringify(scans)}).open('a') as log: log.write('scan\\n')\n return original(*args)\nm.read_database = scan\nm.hook_worker()\n`);
    put(1, generation("response1", { output: 180 }));
    const first = run(destination), results = [], workers = [];
    try {
      await firstRequest;
      for (let i = 0; i < 12; i++) workers.push(run(destination, [], "", null, script).then(r => { results.push(r); return r; }));
      // Twelve concurrent python3 startups: allow a loaded runner the same
      // budget as a detached collector drain.
      for (let i = 0; i < 300 && results.length < 11; i++) await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(results.length, 11, "all but one waiter exit without scanning");
      assert.ok(results.every(r => r.code === 0)); assert.ok(!fs.existsSync(scans));
      put(1, generation("response1", { output: 220 }));
      release(); assert.equal((await first).code, 0);
      assert.ok((await Promise.all(workers)).every(r => r.code === 0));
      assert.equal(fs.readFileSync(scans, "utf8").replaceAll("\r\n", "\n"), "scan\n");
      assert.equal(batches.length, 2);
      assert.equal(batches[1].find(e => e.response_id === "response1").usage.output_tokens, 250);
      // Released queue locks remain reusable on the next hook.
      assert.equal((await run(destination, [], "", null, script)).code, 0);
      assert.equal(fs.readFileSync(scans, "utf8").replaceAll("\r\n", "\n"), "scan\n", "an unchanged hook reuses the completed stamp");
    } finally {
      release(); await first; await Promise.all(workers);
      await new Promise(resolve => proxy.close(resolve));
    }
  });

  test("a worker launch failure preserves both hook response contracts", async () => {
    const script = path.join(home, "launch-failure.py");
    for (const flag of ["--hook", "--post-invocation"]) {
      fs.writeFileSync(script, `import runpy, subprocess, sys\n` +
        `def fail(*args, **kwargs):\n raise OSError('synthetic process limit')\nsubprocess.Popen = fail\n` +
        `sys.argv = [${JSON.stringify(SCRIPT)}, ${JSON.stringify(flag)}]\nrunpy.run_path(${JSON.stringify(SCRIPT)}, run_name='__main__')\n`);
      const result = await run(env, [], "{}", null, script);
      assert.equal(result.code, 0);
      assert.deepEqual(JSON.parse(result.out), flag === "--hook" ? { decision: "stop" } : {});
      assert.match(result.err, /worker launch failed/);
    }
  });
});

// A fake `agy` first on PATH: answers from bin/agy.json, logs every call
// (argv, working directory, environment) to bin/calls.json, and holds the
// /usage probe while bin/hold exists.
const FAKE_AGY = `import json, os, pathlib, sys, time, urllib.request
here = pathlib.Path(__file__).resolve().parent
control = json.loads((here / "agy.json").read_text())
args = sys.argv[1:]
call = {"argv": args, "cwd_empty": not any(pathlib.Path.cwd().iterdir()), "stdin": sys.stdin.read(),
        "probe": os.environ.get("AI_ACTIVITY_ANTIGRAVITY_QUOTA_PROBE"),
        "no_update": os.environ.get("AGY_CLI_DISABLE_AUTO_UPDATE"),
        "leaked": [k for k in ("AI_ACTIVITY_KEY", "AI_ACTIVITY_URL") if k in os.environ]}
if control.get("check_url"):
    call["events"] = json.load(urllib.request.urlopen(control["check_url"]))["total"]["events"]
log = here / "calls.json"
log.write_text(json.dumps((json.loads(log.read_text()) if log.exists() else []) + [call]))
print("AGY STDERR MUST STAY LOCAL", file=sys.stderr)
if args == ["--version"]:
    print(control["version"])
    sys.exit(0)
(here / "probing").touch()
while (here / "hold").exists():
    time.sleep(0.05)
if control.get("fail"):
    sys.exit(1)
if "raw" in control:
    sys.stdout.write(control["raw"])
    sys.exit(0)
print(json.dumps(control["report"]))
`;

function fakeAgy(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(dir, "fake-agy.py"), FAKE_AGY);
    fs.writeFileSync(path.join(dir, "agy.cmd"), `@"${PYTHON}" "%~dp0fake-agy.py" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(dir, "agy"), `#!${PYTHON}\n` + FAKE_AGY, { mode: 0o755 });
  }
}

describe("Antigravity quota reports", () => {
  let srv, home, env, key, bin;
  const callsPath = () => path.join(bin, "calls.json");
  const calls = () => fs.existsSync(callsPath()) ? JSON.parse(fs.readFileSync(callsPath(), "utf8")) : [];
  const argv = () => calls().map(c => c.argv);
  const resetCalls = () => fs.rmSync(callsPath(), { force: true });
  const USAGE = ["-p", "/usage", "--output-format", "json", "--print-timeout", "90s"];
  const statePath = () => path.join(home, ".cache", "ai-activity", "antigravity.json");
  const quotaPath = () => path.join(home, ".cache", "ai-activity", "antigravity-quota.json");
  const quotaState = () => JSON.parse(fs.readFileSync(quotaPath(), "utf8"));
  const clearThrottle = () => fs.rmSync(quotaPath(), { force: true });
  const sample = () => {
    const now = Math.floor(Date.now() / 1000);
    return { status: "SUCCESS", command: { name: "usage", data: { email: "PRIVATE_EMAIL", groups: [
      { display_name: "Gemini Models", buckets: [
        // The shape agy 1.2.11 prints.
        { id: "gemini-5h", name: "Five Hour Limit", window: "5h", remaining_fraction: 0.75, reset_time: new Date((now + 3600) * 1000).toISOString() },
        { bucket_id: "gemini-weekly", remaining: { case: "remainingFraction", value: 0.5 }, reset_time: new Date((now + 86400) * 1000).toISOString() },
      ] },
      { displayName: "Claude and GPT models", buckets: [
        { bucketId: "3p-5h", remainingFraction: 1, resetTime: new Date((now + 7200) * 1000).toISOString() },
        { bucketId: "3p-weekly", remaining: { remainingFraction: 0.3 }, resetTime: new Date((now + 172800) * 1000).toISOString() },
      ] },
    ] } }, credential: "PRIVATE_CREDENTIAL" };
  };
  const collect = (report = sample(), { version = "1.1.11", fail = false, checkUsage = false, key: uploadKey = key, extra = {} } = {}) => {
    fs.writeFileSync(path.join(bin, "agy.json"), JSON.stringify({ version, fail, report,
      check_url: checkUsage ? `${srv.base}/api/u/admin/summary?tool=antigravity` : null }));
    return run({ ...env, AI_ACTIVITY_KEY: uploadKey, AI_ACTIVITY_ANTIGRAVITY_QUOTAS: "1", ...extra });
  };
  const quotas = async () => (await req(srv.base, "GET", "/api/u/admin/quotas")).json.quotas;
  const waitFor = async (file) => {
    for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(fs.existsSync(file), `${file} never appeared`);
  };
  before(async () => {
    srv = await startServer(); key = (await newDevice(srv.base)).key;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-antigravity-quotas-"));
    bin = path.join(home, "bin"); fakeAgy(bin);
    env = { HOME: home, USERPROFILE: home, GEMINI_CLI_HOME: path.join(home, ".gemini"), AI_ACTIVITY_URL: srv.base,
      [PATH_KEY]: bin + path.delimiter + process.env[PATH_KEY] };
  });
  after(() => { srv.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  test("quota probing is off unless AI_ACTIVITY_ANTIGRAVITY_QUOTAS=1", async () => {
    for (const value of [undefined, "0", "true", ""]) {
      clearThrottle(); fs.rmSync(callsPath(), { force: true });
      const extra = { AI_ACTIVITY_ANTIGRAVITY_QUOTAS: value };
      if (value === undefined) delete extra.AI_ACTIVITY_ANTIGRAVITY_QUOTAS;
      const r = await run({ ...env, AI_ACTIVITY_KEY: key, ...extra }); assert.equal(r.code, 0, r.err);
      assert.deepEqual(calls(), [], `${value}: agy must not run`);
    }
    assert.deepEqual((await quotas()).filter(q => q.tool === "antigravity"), []);
  });

  test("CLI report uploads both pools without usage or private fields, then throttles successful probes", async () => {
    const r = await collect(); assert.equal(r.code, 0, r.err);
    assert.deepEqual(argv(), [["--version"], USAGE]);
    for (const call of calls()) {
      assert.equal(call.cwd_empty, true); assert.equal(call.probe, "1");
      assert.deepEqual(call.leaked, []); assert.equal(call.stdin, "");
    }
    assert.ok(!r.err.includes("AGY STDERR") && !r.err.includes("PRIVATE") && !r.out.includes("PRIVATE"));
    const rows = await quotas();
    assert.deepEqual(rows.map(q => [q.account_ref, q.limit_type, q.used_pct]),
      [["claude-gpt", "five_hour", 0], ["claude-gpt", "seven_day", 70], ["gemini", "five_hour", 25], ["gemini", "seven_day", 50]]);
    assert.equal((await req(srv.base, "GET", "/api/u/admin/summary?tool=antigravity")).json.total.events, 0);
    assert.ok(rows.every(q => q.resets_at > q.measured_at));
    const saved = fs.readFileSync(quotaPath(), "utf8");
    for (const secret of [key, "PRIVATE_EMAIL", "PRIVATE_CREDENTIAL"]) {
      assert.ok(!saved.includes(secret)); assert.ok(!JSON.stringify(rows).includes(secret));
    }
    resetCalls();
    assert.equal((await collect()).code, 0);
    assert.deepEqual(calls(), [], "no probe within the successful one-minute interval");
  });

  test("diagnostics tell a missing CLI, an unsupported version and a failed probe apart; failures back off", async () => {
    clearThrottle();
    const missing = await collect(sample(), { extra: { [PATH_KEY]: path.join(home, ".gemini") } });
    assert.equal(missing.code, 0); assert.match(missing.err, /quota report unavailable \(agy CLI not found on PATH\)/);
    for (const version of ["1.1.10", "unknown", "agy 1.0.9 (build 1.2.3)"]) {
      clearThrottle(); resetCalls();
      const r = await collect(sample(), { version }); assert.equal(r.code, 0);
      assert.match(r.err, /quota report unavailable \(agy version [^;]+; 1\.1\.11 or later required\)/);
      assert.deepEqual(argv(), [["--version"]], `${version} must never receive /usage`);
    }
    clearThrottle(); resetCalls();
    assert.equal((await collect(sample(), { version: "Antigravity CLI 1.2.0 (abc123)" })).code, 0);
    assert.deepEqual(argv(), [["--version"], USAGE], "a version inside other text is found");
    clearThrottle();
    const failed = await collect(sample(), { fail: true }); assert.equal(failed.code, 0, failed.err);
    assert.match(failed.err, /quota report unavailable \(agy -p \/usage failed\)/);
    resetCalls();
    assert.equal((await collect()).code, 0);
    assert.deepEqual(calls(), [], "failed probes back off across processes");
    const saved = quotaState(); assert.equal(saved.failed, true);
    saved.tried_at -= 301; fs.writeFileSync(quotaPath(), JSON.stringify(saved));
    assert.equal((await collect()).code, 0, "retry succeeds after five-minute backoff");
    assert.equal(quotaState().failed, false);
    clearThrottle();
    assert.equal((await collect(sample(), { key: "invalid-device-key" })).code, 1);
    assert.equal(quotaState().failed, true);
    clearThrottle();
    assert.equal((await collect()).code, 0);
    assert.equal(quotaState().failed, false);
  });

  test("unknown, disabled, duplicate, invalid and expired buckets cannot produce quota measurements", async () => {
    clearThrottle();
    const invalid = sample();
    invalid.command.data.groups = [{ buckets: [
      { bucketId: "unknown-weekly", remainingFraction: 0.1 },
      { bucketId: "gemini-5h", remainingFraction: 0.5, disabled: true },
      { bucketId: "gemini-weekly", remainingFraction: 0.9 },
      { bucketId: "gemini-weekly", remainingFraction: 0.1 },
      { bucketId: "3p-5h", remainingFraction: 0.5, resetTime: "2020-01-01T00:00:00Z" },
      { bucketId: "3p-weekly", remainingFraction: 1.1 },
    ] }];
    const before = await quotas();
    assert.match((await collect(invalid)).err, /quota report unavailable/);
    assert.deepEqual(await quotas(), before);
    invalid.status = "FAILED";
    clearThrottle();
    assert.match((await collect(invalid)).err, /quota report unavailable/);
    assert.deepEqual(await quotas(), before);
    // Untouched windows (full, resetting a whole window from now, or never)
    // were not started: they stay unavailable rather than showing 0%.
    const unused = sample(), now = Math.floor(Date.now() / 1000);
    unused.command.data.groups = [{ buckets: [
      { id: "gemini-5h", window: "5h", remaining_fraction: 1, reset_time: new Date((now + 18000) * 1000).toISOString() },
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 1, reset_time: new Date((now + 604800 - 60) * 1000).toISOString() },
      { id: "3p-5h", window: "5h", remaining_fraction: 1 },
    ] }];
    clearThrottle();
    assert.match((await collect(unused)).err, /quota report unavailable/);
    assert.deepEqual(await quotas(), before);
    // The real API also rejects percentages outside the measured range and
    // implausible resets even if a client bypasses the Python parser.
    await req(srv.base, "POST", "/api/ingest/antigravity", { key, body: { messages: [], account_ref: "invalid", rate_limits: {
      five_hour: { used_percentage: 101 }, seven_day: { used_percentage: -1 }, custom: { used_percentage: 10 },
    } } });
    assert.deepEqual(await quotas(), before);
    for (const ref of [undefined, "default", "unknown", "Gemini", "gemini "]) {
      await req(srv.base, "POST", "/api/ingest/antigravity", { key, body: {
        messages: [], account_ref: ref, rate_limits: { five_hour: { used_percentage: 25 } },
      } });
      assert.deepEqual(await quotas(), before, "unknown pools must not store invisible quota rows");
    }
  });

  test("quota subprocess hooks return normally without spawning recursive collectors", async () => {
    const snapshot = () => [statePath(), quotaPath()].map(p => fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
    const prior = snapshot();
    for (const arg of ["--hook", "--post-invocation"]) {
      const r = await run({ ...env, AI_ACTIVITY_KEY: key, AI_ACTIVITY_ANTIGRAVITY_QUOTA_PROBE: "1" }, [arg], "{}");
      assert.equal(r.code, 0); assert.deepEqual(JSON.parse(r.out), arg === "--hook" ? { decision: "stop" } : {});
    }
    await new Promise(resolve => setTimeout(resolve, 2300));
    assert.deepEqual(snapshot(), prior);
  });

  test("token uploads finish before a failing quota probe starts", async () => {
    const dir = path.join(home, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, "quota-timeout.db"));
    db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    db.prepare("INSERT INTO gen_metadata VALUES (1, ?)").run(generation("before-probe")); db.close();
    clearThrottle(); resetCalls();
    assert.equal((await collect(sample(), { fail: true, checkUsage: true })).code, 0);
    assert.deepEqual(calls().map(c => c.events), [1, 1]);
    resetCalls();
    assert.equal((await collect(sample(), { checkUsage: true })).code, 0);
    assert.deepEqual(calls(), []);
  });

  test("a slow probe runs outside the collection lock; a concurrent run collects tokens and skips probing", async () => {
    clearThrottle(); resetCalls();
    fs.rmSync(path.join(bin, "probing"), { force: true });
    fs.writeFileSync(path.join(bin, "hold"), "");
    const slow = collect();
    try {
      await waitFor(path.join(bin, "probing"));
      const db = new Database(path.join(home, ".gemini", "antigravity-cli", "conversations", "quota-timeout.db"));
      db.prepare("INSERT INTO gen_metadata VALUES (2, ?)").run(generation("during-probe")); db.close();
      clearThrottle();
      const quick = await collect(); assert.equal(quick.code, 0, quick.err);
      assert.equal((await req(srv.base, "GET", "/api/u/admin/summary?tool=antigravity")).json.total.events, 2);
      assert.deepEqual(argv(), [["--version"], USAGE], "the concurrent run never probes");
    } finally { fs.rmSync(path.join(bin, "hold"), { force: true }); }
    assert.equal((await slow).code, 0);
  });

  test("a refused quota upload backs off quotas only, never token uploads", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-antigravity-quota429-"));
    const dir = path.join(other, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, "limited.db"));
    db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    db.prepare("INSERT INTO gen_metadata VALUES (1, ?)").run(generation("t1"));
    const bodies = [];
    const proxy = http.createServer(async (request, response) => {
      let body = ""; for await (const b of request) body += b;
      const payload = JSON.parse(body); bodies.push(payload);
      response.setHeader("content-type", "application/json");
      if (!payload.messages.length) { response.writeHead(429, { "Retry-After": "3600" }); response.end("{}"); return; }
      response.end(JSON.stringify({ ok: true, messages: payload.messages.length }));
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const local = { ...env, HOME: other, USERPROFILE: other, GEMINI_CLI_HOME: path.join(other, ".gemini"),
      AI_ACTIVITY_URL: `http://127.0.0.1:${proxy.address().port}`, AI_ACTIVITY_KEY: "test-key", AI_ACTIVITY_ANTIGRAVITY_QUOTAS: "1" };
    const cache = path.join(other, ".cache", "ai-activity");
    try {
      fs.writeFileSync(path.join(bin, "agy.json"), JSON.stringify({ version: "1.1.11", report: sample() }));
      const before = Date.now() / 1000;
      assert.equal((await run(local)).code, 1, "a refused quota upload is reported");
      assert.deepEqual(bodies.map(b => b.messages.length), [1, 0]);
      assert.equal(targetOffsets(path.join(cache, "antigravity.json"), local.AI_ACTIVITY_URL, "test-key").retry, undefined);
      const retry = JSON.parse(fs.readFileSync(path.join(cache, "antigravity-quota.json"), "utf8")).retry_at - before;
      assert.ok(retry > 3597 && retry <= 3603, String(retry));
      db.prepare("INSERT INTO gen_metadata VALUES (2, ?)").run(generation("t2"));
      const next = await run(local); assert.equal(next.code, 0, next.err);
      assert.deepEqual(bodies.slice(2).map(b => b.messages.map(e => e.response_id)), [["t2"]]);
    } finally {
      db.close(); await new Promise(resolve => proxy.close(resolve));
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

// agy 1.5.22 and later: `agy usage --json`, a subcommand that sends no prompt.
describe("Antigravity quota reports through agy usage --json", () => {
  let srv, home, env, key, bin;
  const callsPath = () => path.join(bin, "calls.json");
  const calls = () => fs.existsSync(callsPath()) ? JSON.parse(fs.readFileSync(callsPath(), "utf8")) : [];
  const quotaPath = () => path.join(home, ".cache", "ai-activity", "antigravity-quota.json");
  const fresh = () => { fs.rmSync(quotaPath(), { force: true }); fs.rmSync(callsPath(), { force: true }); };
  const iso = (seconds) => new Date((Math.floor(Date.now() / 1000) + seconds) * 1000).toISOString();
  const bucket = (id, window, fraction, reset) => ({ id, name: id, window, remaining_fraction: fraction, reset_time: reset });
  const report = (groups, status = "SUCCESS") => ({ status, command: { name: "usage", data: { groups } } });
  const sample = () => report([
    { name: "Gemini", buckets: [bucket("gemini-5h", "5h", 0.83, iso(3600)), bucket("gemini-weekly", "weekly", 0.4, iso(86400)),
      bucket("gemini-daily", "daily", 0.1, iso(3600))] },
    // Ids that do not name a pool take their group's; the window comes from `window`.
    { name: "Claude/GPT", buckets: [bucket("3p-5h", "5h", 0.5, iso(7200)), bucket("frontier", "weekly", 0.25, iso(172800)),
      bucket("frontier-monthly", "monthly", 0, iso(86400))] },
  ]);
  const collect = (control) => {
    fs.writeFileSync(path.join(bin, "agy.json"), JSON.stringify({ version: "1.5.22", ...control }));
    return run({ ...env, AI_ACTIVITY_KEY: key, AI_ACTIVITY_ANTIGRAVITY_QUOTAS: "1" });
  };
  const quotas = async () => (await req(srv.base, "GET", "/api/u/admin/quotas")).json.quotas
    .filter(q => q.tool === "antigravity").map(q => [q.account_ref, q.limit_type, q.used_pct]);
  before(async () => {
    srv = await startServer(); key = (await newDevice(srv.base)).key;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-antigravity-usage-json-"));
    bin = path.join(home, "bin"); fakeAgy(bin);
    env = { HOME: home, USERPROFILE: home, GEMINI_CLI_HOME: path.join(home, ".gemini"), AI_ACTIVITY_URL: srv.base,
      [PATH_KEY]: bin + path.delimiter + process.env[PATH_KEY] };
  });
  after(() => { srv.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  test("malformed, failed or incomplete reports record nothing", async () => {
    const cases = [
      [{ raw: "not json" }, /agy usage --json printed invalid JSON/],
      [{ raw: "" }, /agy usage --json printed invalid JSON/],
      [{ fail: true }, /agy usage --json failed/],
      [{ raw: JSON.stringify(sample()) + " ".repeat(256 * 1024) }, /agy usage --json failed/],
      [{ report: { ...sample(), status: "ERROR" } }, /no supported quota bucket in agy usage --json/],
      [{ report: report([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", reset_time: iso(3600) },
        { id: "gemini-weekly", window: "weekly", remaining_fraction: "0.5", reset_time: iso(3600) },
        { id: "3p-5h", window: "5h", remaining_fraction: -0.1 },
        { id: "3p-weekly", window: "5h", remaining_fraction: 0.5 }] }]) }, /no supported quota bucket/],
      // Two buckets for one pool and window: neither is guessed.
      [{ report: report([{ name: "Gemini", buckets: [bucket("gemini-pro", "5h", 0.5, iso(3600)), bucket("gemini-flash", "5h", 0.9, iso(3600))] },
        { name: "Claude/GPT", buckets: [bucket("gemini-weekly", "weekly", 0.5, iso(3600))] },
        { name: "Other", buckets: [bucket("other-5h", "5h", 0.5, iso(3600))] }]) }, /no supported quota bucket/],
    ];
    for (const [control, message] of cases) {
      fresh();
      const r = await collect(control); assert.equal(r.code, 0, r.err);
      assert.match(r.err, message);
      assert.deepEqual(calls().map(c => c.argv), [["--version"], ["usage", "--json"]]);
    }
    assert.deepEqual(await quotas(), []);
  });

  test("records both pools and both windows, dropping other windows", async () => {
    fresh();
    const r = await collect({ report: sample() }); assert.equal(r.code, 0, r.err);
    assert.ok(!r.err.includes("AGY STDERR"));
    assert.deepEqual(calls().map(c => c.argv), [["--version"], ["usage", "--json"]]);
    for (const call of calls()) {
      assert.equal(call.cwd_empty, true); assert.equal(call.probe, "1");
      assert.deepEqual(call.leaked, []); assert.equal(call.stdin, "");
    }
    assert.equal(calls()[1].no_update, "true", "agy must not update itself during the probe");
    assert.deepEqual((await quotas()).sort(),
      [["claude-gpt", "five_hour", 50], ["claude-gpt", "seven_day", 75], ["gemini", "five_hour", 17], ["gemini", "seven_day", 60]]);
  });

  test("agy 1.1.11 to 1.5.21 keeps the print-mode /usage probe", async () => {
    for (const version of ["1.1.11", "1.5.21", "agy 1.5.21 (abc)"]) {
      fresh();
      assert.equal((await collect({ version, report: sample() })).code, 0);
      assert.deepEqual(calls().map(c => c.argv),
        [["--version"], ["-p", "/usage", "--output-format", "json", "--print-timeout", "90s"]]);
      assert.equal(calls()[1].no_update, null);
    }
    for (const version of ["1.5.26", "2.0.0"]) {
      fresh();
      assert.equal((await collect({ version, report: sample() })).code, 0);
      assert.deepEqual(calls().map(c => c.argv), [["--version"], ["usage", "--json"]]);
    }
  });
});

// Scan/upload/checkpoint scenarios against a fake ingest server.
async function scanFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-antigravity-budget-"));
  const dir = path.join(home, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const batches = [], accepted = new Map();
  let refuse = false;
  const proxy = http.createServer(async (request, response) => {
    let body = ""; for await (const b of request) body += b;
    const payload = JSON.parse(body); batches.push(payload.messages);
    response.setHeader("content-type", "application/json");
    if (refuse) { response.statusCode = 400; response.end("{}"); return; }
    for (const e of payload.messages) accepted.set(e.session_id + ":" + e.response_id, e);
    response.end(JSON.stringify({ ok: true, messages: payload.messages.length }));
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const env = { HOME: home, USERPROFILE: home, GEMINI_CLI_HOME: path.join(home, ".gemini"),
    AI_ACTIVITY_URL: `http://127.0.0.1:${proxy.address().port}`, AI_ACTIVITY_KEY: "test-key" };
  const add = (name, records, steps = []) => {
    const db = new Database(path.join(dir, name + ".db"));
    db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)");
    db.transaction(() => {
      for (const [i, blob] of records.entries()) db.prepare("INSERT INTO gen_metadata VALUES (?, ?)").run(i + 1, blob);
      for (const [i, blob] of steps.entries()) db.prepare("INSERT INTO steps VALUES (?, ?)").run(i + 1, blob);
    })();
    db.close();
  };
  const statePath = path.join(home, ".cache", "ai-activity", "antigravity.json");
  /** This target's checkpoints; the whole file (raw); replacing the file. */
  const state = () => targetOffsets(statePath, env.AI_ACTIVITY_URL, env.AI_ACTIVITY_KEY);
  const raw = () => fs.readFileSync(statePath, "utf8");
  const writeFile = (value) => { fs.mkdirSync(path.dirname(statePath), { recursive: true }); fs.writeFileSync(statePath, JSON.stringify(value)); };
  const writeState = (value) => writeFile({ targets: { [collectorTarget(env.AI_ACTIVITY_URL, env.AI_ACTIVITY_KEY)]: value } });
  const collect = async (setup = "") => {
    const script = path.join(home, "scan-test.py");
    fs.writeFileSync(script, `import importlib.util, time\nspec = importlib.util.spec_from_file_location('collector', ${JSON.stringify(SCRIPT)})\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\n` +
      setup + "try:\n m.collect()\nexcept Exception:\n import traceback\n traceback.print_exc()\n raise SystemExit(1)\n");
    return run(env, [], "", null, script);
  };
  /** Ends the back-off after a failed upload, as time would; its count of failures stays. */
  const expire = () => {
    const v = state();
    assert.ok(v.retry, "backing off");
    writeState({ ...v, retry: { ...v.retry, failed_at: v.retry.failed_at - 90000, retry_at: v.retry.retry_at - 90000 } });
  };
  return { add, state, raw, expire, writeFile, writeState, env, collect, accepted, batches, dir, home, refuse: value => refuse = value,
    close: async () => { await new Promise(resolve => proxy.close(resolve)); fs.rmSync(home, { recursive: true, force: true }); } };
}

test("large step tables are streamed and date generations without their own timestamp", async () => {
  const f = await scanFixture();
  try {
    f.add("large", [generation("first"), generation("matched", { when: null, step: "unique", bot: "unique" })],
      [...Array.from({ length: 20 }, () => bytes(127, Buffer.alloc(1000))),
        Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "unique"), bytes(9, bytes(7, "unique"))])]);
    f.refuse(true); assert.equal((await f.collect()).code, 1);
    assert.equal(f.accepted.size, 0);
    f.refuse(false); f.expire(); assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.size, 2);
    assert.equal(f.accepted.get("large:matched").occurred_at, WHEN + 60);
    const calls = f.batches.length;
    assert.equal((await f.collect()).code, 0); assert.equal(f.batches.length, calls);
  } finally { await f.close(); }
});

test("ambiguous step keys stay undated and duplicate responses upload once with final counts", async () => {
  const f = await scanFixture();
  try {
    f.add("dupes", [generation("final", { output: 80 }),
      generation("ambiguousA", { when: null, step: "shared", bot: "shared" }),
      generation("final", { output: 20 }),
      generation("ambiguousB", { when: null, step: "shared", bot: "shared" })],
    [Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "shared"), bytes(9, bytes(7, "shared"))])]);
    for (let i = 0; i < 2; i++) assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.size, 1); assert.equal(f.batches.length, 1);
    assert.equal(f.accepted.get("dupes:final").usage.output_tokens, 110);
  } finally { await f.close(); }
});

test("CLI 1.2.12 layout imports uncached input, cache, text and thinking once", async () => {
  const f = await scanFixture();
  try {
    f.add("cli1212", [
      generation1212("resp-seq-0", { input: 12, output: 7, step: "s0", request: "traj-0" }),
      generation1212("resp-seq-1", { input: 31, output: 11, step: "s1", request: "traj-1" }),
      generation1212("resp-seq-2", { input: 33, output: 13, thinking: 6, cached: 4, step: "s2", request: "traj-2" }),
    ], [steps1212("s0", "resp-seq-0"), steps1212("s1", "resp-seq-1"), steps1212("s2", "resp-seq-2")]);
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.size, 3);
    const first = f.accepted.get("cli1212:resp-seq-0");
    assert.equal(first.usage.input_tokens, 12, "the 1036 constant is not input");
    assert.equal(first.usage.output_tokens, 7);
    assert.equal(first.usage.cache_read_tokens, 0);
    assert.equal(first.model, "gemini-test");
    assert.equal(first.occurred_at, WHEN + 60);
    const third = f.accepted.get("cli1212:resp-seq-2");
    assert.equal(third.usage.input_tokens, 33, "37 prompt minus 4 cached");
    assert.equal(third.usage.cache_read_tokens, 4);
    assert.equal(third.usage.output_tokens, 19, "13 text plus 6 thinking, once");
    const calls = f.batches.length;
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.batches.length, calls, "replay sends nothing");
  } finally { await f.close(); }
});

test("CLI 1.2.12 partial then final counts once, and request_id dates rows without a usage id", async () => {
  const f = await scanFixture();
  try {
    f.add("cli1212partial", [generation1212("resp-partial", { input: 12, output: 2, step: "sp", request: "traj-p" })],
      [steps1212("sp", "resp-partial")]);
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.get("cli1212partial:resp-partial").usage.output_tokens, 2);
    const db = new Database(path.join(f.dir, "cli1212partial.db"));
    db.prepare("UPDATE gen_metadata SET data=? WHERE idx=1").run(
      generation1212("resp-partial", { input: 12, output: 7, step: "sp", request: "traj-p" }));
    db.close();
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.get("cli1212partial:resp-partial").usage.output_tokens, 7);
    assert.equal(f.accepted.size, 1);
    // No usage.7: the chat.20 request_id is the stable id, dated by its step.
    f.add("cli1212req", [generation1212("traj-9-0", { input: 5, output: 3, step: "sq", useRequestId: true })],
      [Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "sq")])]);
    assert.equal((await f.collect()).code, 0);
    const fallback = f.accepted.get("cli1212req:traj-9-0");
    assert.ok(fallback, "request_id fallback imports the row");
    assert.equal(fallback.usage.input_tokens, 5);
    assert.equal(fallback.occurred_at, WHEN + 60);
  } finally { await f.close(); }
});

test("CLI 1.5.26 rows repeating the response id in usage.11 keep the request_id layout", async () => {
  const f = await scanFixture();
  try {
    f.add("cli1526", [
      generation1212("resp-1526", { input: 12, output: 7, step: "t0", request: "traj-t0", repeatId: true }),
      generation1212("resp-1526-claude", { input: 9, output: 6, model: "claude-opus-test", step: "t1",
        request: "traj-t1", repeatId: true }),
    ], [steps1212("t0", "resp-1526"), steps1212("t1", "resp-1526-claude")]);
    assert.equal((await f.collect()).code, 0);
    const row = f.accepted.get("cli1526:resp-1526");
    assert.ok(row, "the response id is the event id");
    assert.equal(row.usage.input_tokens, 12, "the 1036 constant is not input, even next to usage.11");
    assert.equal(row.usage.output_tokens, 7);
    assert.equal(row.occurred_at, WHEN + 60);
    assert.ok(!f.accepted.has("cli1526:resp-1526-claude"),
      "unverified non-Gemini rows stay skipped, usage.11 or not");
  } finally { await f.close(); }
});

test("legacy rows with a request_id and their own bot id keep the legacy rules", async () => {
  const f = await scanFixture();
  try {
    f.add("legacyreq", [
      generation("legacy-a", { output: 20, step: "l0", bot: "shared-bot", request: "traj-l0" }),
      generation("legacy-b", { output: 21, step: "l1", bot: "shared-bot", request: "traj-l1" }),
    ]);
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.size, 2, "usage.11 stays the id: one event per response, not one per bot");
    assert.equal(f.accepted.get("legacyreq:legacy-a").usage.input_tokens, 110, "legacy input keeps usage.1");
    assert.equal(f.accepted.get("legacyreq:legacy-b").usage.output_tokens, 51);
    assert.ok(!f.accepted.has("legacyreq:shared-bot"));
  } finally { await f.close(); }
});

test("legacy and CLI 1.2.12 rows share one database without double counting", async () => {
  const f = await scanFixture();
  try {
    f.add("mixed", [
      generation("legacy1", { output: 20, step: "m0", bot: "b0" }),
      generation1212("resp-new-1", { input: 12, output: 7, step: "m1", request: "traj-m1" }),
      generation1212("resp-new-2", { input: 8, output: 5, step: "m2", request: "traj-m2", badStamp: true }),
      generation("legacy-claude", { output: 24, model: "claude-opus-test", step: "m3", bot: "b3" }),
      generation1212("resp-new-claude", { input: 9, output: 6, model: "claude-opus-test", step: "m4", request: "traj-m4" }),
    ], [
      Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "m0"), bytes(9, bytes(7, "b0"))]),
      steps1212("m1", "resp-new-1"),
      steps1212("m2", "resp-new-2"),
      Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "m3"), bytes(9, bytes(7, "b3"))]),
      steps1212("m4", "resp-new-claude"),
    ]);
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.size, 4);
    assert.equal(f.accepted.get("mixed:legacy1").usage.input_tokens, 110);
    assert.equal(f.accepted.get("mixed:resp-new-1").usage.input_tokens, 12);
    assert.equal(f.accepted.get("mixed:resp-new-2").usage.input_tokens, 8, "sentinel timestamp falls back to steps");
    assert.equal(f.accepted.get("mixed:legacy-claude").usage.input_tokens, 110,
      "legacy Claude rows keep the legacy input rule");
    assert.ok(!f.accepted.has("mixed:resp-new-claude"),
      "unverified non-Gemini layouts stay skipped instead of guessing input");
  } finally { await f.close(); }
});

test("CLI 1.2.12 ambiguous steps and missing ids stay skipped", async () => {
  const f = await scanFixture();
  try {
    // One turn whose step key matches two different step timestamps: undated.
    f.add("cli1212amb", [generation1212("resp-amb", { input: 5, output: 3, step: "samb", request: "traj-amb" })],
      [steps1212("samb", "resp-amb", WHEN + 60), steps1212("samb", "resp-amb", WHEN + 120)]);
    // No usage.7 and no request_id: no stable id, skipped with a diagnostic.
    const noId = (() => {
      const usage = Buffer.concat([integer(1, 1036), integer(2, 5), integer(3, 3), integer(10, 3)]);
      const chat = Buffer.concat([bytes(4, usage), bytes(19, "gemini-test")]);
      return Buffer.concat([bytes(1, chat), bytes(4, "noid-step")]);
    })();
    f.add("cli1212noid", [noId],
      [Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "noid-step")])]);
    const r = await f.collect();
    assert.equal(r.code, 0);
    assert.ok(!f.accepted.has("cli1212amb:resp-amb"), "ambiguous step timestamps stay undated");
    assert.ok(![...f.accepted.keys()].some((k) => k.startsWith("cli1212noid:")),
      "rows without any id stay skipped");
  } finally { await f.close(); }
});

test("CLI 1.2.12 rows sharing one request_id count once, with the largest response", async () => {
  const f = await scanFixture();
  try {
    // One turn, two model calls, no API response ids: both rows carry the
    // turn's request_id and cannot be told apart.
    f.add("cli1212shared", [
      generation1212("shared-req-0", { input: 5, output: 3, step: "ss", useRequestId: true }),
      generation1212("shared-req-0", { input: 9, output: 11, step: "ss", useRequestId: true }),
    ], [Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "ss")])]);
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.size, 1);
    assert.equal(f.accepted.get("cli1212shared:shared-req-0").usage.output_tokens, 11);
  } finally { await f.close(); }
});

test("a parser upgrade re-reads databases stamped by an older collector", async () => {
  const f = await scanFixture();
  try {
    f.add("upgraded", [generation("legacy-u", { output: 20, step: "u0", bot: "ub0" }),
      generation1212("resp-u-1", { input: 12, output: 7, step: "u1", request: "traj-u1" })],
    [Buffer.concat([bytes(1, stamp(WHEN + 60)), bytes(12, "u0"), bytes(9, bytes(7, "ub0"))]),
      steps1212("u1", "resp-u-1")]);
    // v2 stamped this database while skipping every row, and never wrote a
    // version key. v3 must read it again instead of trusting that stamp.
    const stampV2 = `import hashlib, json, pathlib\n` +
      `p = pathlib.Path(${JSON.stringify(path.join(f.dir, "upgraded.db"))})\n` +
      `name = hashlib.sha256(str(p.resolve()).encode()).hexdigest()\n` +
      `state_path = pathlib.Path(${JSON.stringify(path.join(f.home, ".cache", "ai-activity", "antigravity.json"))})\n` +
      `state_path.parent.mkdir(parents=True, exist_ok=True)\n` +
      `state_path.write_text(json.dumps({"targets": {m.target(): {"files": {name: {"stamp": m.file_stamp(p), "sent": {}}}}}}))\n`;
    assert.equal((await f.collect(stampV2)).code, 0);
    assert.equal(f.accepted.size, 2, "stamped history is imported after the upgrade");
    assert.deepEqual(f.batches.map((b) => b.length), [2]);
    assert.equal(f.accepted.get("upgraded:resp-u-1").usage.input_tokens, 12);
    const calls = f.batches.length;
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.batches.length, calls, "the re-read settles the new stamp");
  } finally { await f.close(); }
});

test("unchanged sources skip SQLite scans; old-row WAL edits invalidate stamps", async () => {
  const f = await scanFixture();
  let db;
  try {
    f.add("wal", [generation("old")]);
    db = new Database(path.join(f.dir, "wal.db")); db.pragma("journal_mode = WAL");
    db.prepare("UPDATE gen_metadata SET data=? WHERE idx=1").run(generation("old"));
    assert.equal((await f.collect()).code, 0);
    assert.equal(Object.keys(f.state().files).length, 1);
    const noScan = "m.read_database = lambda *args: (_ for _ in ()).throw(AssertionError('unchanged source scanned'))\n";
    assert.equal((await f.collect(noScan)).code, 0);
    const before = fs.statSync(path.join(f.dir, "wal.db")).mtimeMs;
    db.prepare("UPDATE gen_metadata SET data=? WHERE idx=1").run(generation("old", { output: 80 }));
    assert.equal(fs.statSync(path.join(f.dir, "wal.db")).mtimeMs, before, "change is in WAL only");
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.get("wal:old").usage.output_tokens, 110);
    db.close(); db = null;
    assert.equal((await f.collect()).code, 0, "WAL disappearance also invalidates stamp");
  } finally { db?.close(); await f.close(); }
});

test("writes during a read cannot certify an unchanged snapshot", async () => {
  const f = await scanFixture();
  try {
    f.add("racing", [generation("first")]);
    const setup = `original = m.read_database\ndef racing(*args):\n result = original(*args)\n import sqlite3\n with sqlite3.connect(args[0]) as db:\n  db.execute('INSERT INTO gen_metadata VALUES (2, ?)', (bytes.fromhex('${generation("second").toString("hex")}'),))\n return result\nm.read_database = racing\n`;
    assert.equal((await f.collect(setup)).code, 0);
    assert.equal(f.accepted.size, 1);
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.size, 2);
  } finally { await f.close(); }
});

test("discovery excludes app-root databases and prunes checkpoints for deleted conversations", async () => {
  const f = await scanFixture();
  try {
    f.add("valid", [generation("valid")]);
    fs.copyFileSync(path.join(f.dir, "valid.db"), path.join(f.dir, "..", "decoy.db"));
    assert.equal((await f.collect()).code, 0);
    assert.equal(f.accepted.size, 1);
    fs.unlinkSync(path.join(f.dir, "valid.db"));
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual(f.state().files, {});
  } finally { await f.close(); }
});

test("unconfigured placeholders fail before database discovery or cache creation", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-unconfigured-"));
  try {
    for (const config of [{ AI_ACTIVITY_URL: "<server>", AI_ACTIVITY_KEY: "test" },
      { AI_ACTIVITY_URL: "http://localhost", AI_ACTIVITY_KEY: "<device key>" }]) {
      assert.equal((await run({ HOME: home, USERPROFILE: home, ...config })).code, 1);
      assert.ok(!fs.existsSync(path.join(home, ".cache")));
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("first HTTP failure stops sources and quota probing; Retry-After delays retries", async () => {
  const f = await scanFixture();
  try {
    f.add("first", Array.from({ length: 250 }, (_, i) => generation(`response${i}`)));
    f.add("second", [generation("other")]);
    const setup = `m.MAX_BATCH_ROWS = 200\nimport urllib.error\nimport urllib.request\nopen_original = urllib.request.OpenerDirector.open\ncalls = 0\ndef fail_second(self, *args, **kwargs):\n global calls\n calls += 1\n if calls == 2:\n  raise urllib.error.HTTPError('redacted', 429, 'limited', {'Retry-After': '120'}, None)\n return open_original(self, *args, **kwargs)\nurllib.request.OpenerDirector.open = fail_second\nm.os.environ['AI_ACTIVITY_ANTIGRAVITY_QUOTAS'] = '1'\nm.read_quotas = lambda: (_ for _ in ()).throw(AssertionError('quota probe after upload failure'))\n`;
    assert.equal((await f.collect(setup)).code, 1);
    assert.equal(f.accepted.size, 200);
    assert.equal(f.batches.length, 1);
    assert.ok(Object.values(f.state().files).every(entry => !entry.stamp));
    assert.equal((await f.collect()).code, 1);
    assert.equal(f.batches.length, 1, "Retry-After suppresses every upload");
    const noWait = "import time\noriginal_time = time.time\ntime.time = lambda: original_time() + 121\n";
    assert.equal((await f.collect(noWait)).code, 0);
    assert.equal(f.accepted.size, 251);
    assert.equal(f.batches.slice(1).flat().length, 51, "accepted batches are not sent again");
    assert.equal(Object.keys(f.state().files).length, 2);
  } finally { await f.close(); }
});

test("Windows detach requests console/group/job independence and falls back only for denied breakaway", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-detach-"));
  try {
    const script = path.join(home, "detach.py");
    fs.writeFileSync(script, `import importlib.util, types\nspec = importlib.util.spec_from_file_location('collector', ${JSON.stringify(SCRIPT)})\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nm.os = types.SimpleNamespace(name='nt')\nm.subprocess.DETACHED_PROCESS = 8\nm.subprocess.CREATE_NEW_PROCESS_GROUP = 512\nm.subprocess.CREATE_BREAKAWAY_FROM_JOB = 16777216\ncalls = []\ndef popen(*args, **kwargs):\n calls.append(kwargs['creationflags'])\n if len(calls) == 1:\n  e = OSError('denied'); e.winerror = 5; raise e\nm.subprocess.Popen = popen\nm.launch_worker()\nassert calls == [8 | 512 | 16777216, 8 | 512]\n`);
    const result = await run({}, [], "", null, script);
    assert.equal(result.code, 0, result.err);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});


const FAIL_OPEN = (error) => `import urllib.request, urllib.error\ndef fail(*args, **kwargs):\n raise ${error}\nurllib.request.OpenerDirector.open = fail\n`;
const NO_READ = "m.read_database = lambda *args: (_ for _ in ()).throw(AssertionError('read during the back-off'))\nm.databases = m.read_database\n";

test("a longer Retry-After wins over the back-off, a shorter, past or malformed one does not", async () => {
  const f = await scanFixture();
  try {
    f.add("retrydate", [generation("one")]);
    const date = (s) => new Date(Date.now() + s * 1000).toUTCString();
    for (const [code, headers, seconds] of [[503, { "Retry-After": date(120) }, 120], [429, { "Retry-After": "300" }, 300],
      [429, { "Retry-After": "999999999" }, 86400], [429, {}, 30], [429, { "Retry-After": "5" }, 30],
      [503, { "Retry-After": "nonsense" }, 30], [503, { "Retry-After": date(-600) }, 30], [500, {}, 30]]) {
      f.writeState({});
      const r = await f.collect(FAIL_OPEN(`urllib.error.HTTPError('redacted', ${code}, 'refused', ${JSON.stringify(headers)}, None)`));
      assert.equal(r.code, 1);
      const { failures, failed_at, retry_at } = f.state().retry, delay = retry_at - failed_at;
      assert.equal(failures, 1);
      assert.ok(delay > seconds - 15 && delay <= seconds + 1, `${code} ${JSON.stringify(headers)}: ${delay}`);
    }
    assert.equal(f.batches.length, 0);
  } finally { await f.close(); }
});

test("any failed upload backs off, twice as long each time up to 15 minutes, and a success clears it", async () => {
  const f = await scanFixture();
  try {
    f.add("a", [generation("one")]);
    const port = await new Promise(resolve => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    const refused = `m.SERVER = 'http://127.0.0.1:${port}'\n`;
    const r = await f.collect(refused);
    assert.equal(r.code, 1); assert.match(r.err, /refused|10061/i);
    const first = Object.values(JSON.parse(f.raw()).targets)[0].retry;
    assert.equal(first.failures, 1); assert.ok(Math.abs(first.retry_at - first.failed_at - 30) < 0.01);
    const held = await f.collect(refused + NO_READ);
    assert.equal(held.code, 1); assert.match(held.err, /the last upload failed; next try in \d+ s/);
    assert.doesNotMatch(held.err, /AssertionError/);
    // Per server and key: this one was never refused. Each kind of failure counts.
    const failures = ["TimeoutError('timed out')", "urllib.error.HTTPError('x', 500, 'x', {}, None)", "urllib.error.HTTPError('x', 401, 'x', {}, None)",
      "urllib.error.URLError('offline')", "TimeoutError('timed out')", "urllib.error.HTTPError('x', 502, 'x', {}, None)", "OSError('reset')"];
    const delays = [];
    for (const failure of failures) {
      assert.equal((await f.collect(FAIL_OPEN(failure))).code, 1);
      const { failed_at, retry_at } = f.state().retry;
      delays.push(Math.round(retry_at - failed_at));
      const before = f.raw();
      assert.match((await f.collect(NO_READ)).err, /next try in/);
      assert.equal(f.raw(), before, "a held-back run neither counts nor writes");
      f.expire();
    }
    assert.deepEqual(delays, [30, 60, 120, 240, 480, 900, 900]);
    assert.equal(f.batches.length, 0);
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual([...f.accepted.keys()], ["a:one"]); assert.equal(f.state().retry, undefined);
    f.add("b", [generation("two")]); f.refuse(true);
    assert.equal((await f.collect()).code, 1); assert.equal(f.state().retry.failures, 1, "the count starts again");
  } finally { await f.close(); }
});

test("a corrupt back-off, one from a clock that moved back, or v6's never holds uploads up", async () => {
  const f = await scanFixture();
  try {
    const now = Date.now() / 1000;
    const bad = [5, "x", [], null, {}, { failures: "x", failed_at: "x", retry_at: "x" }, { failures: 1, failed_at: now, retry_at: null },
      { failures: 1, failed_at: now + 3600, retry_at: now + 3630 }, { failures: 1, failed_at: now - 5, retry_at: now + 10 * 86400 }];
    for (const [i, retry] of bad.entries()) {
      f.add(`c${i}`, [generation("one")]);
      f.writeState({ ...(i ? f.state() : {}), retry });
      const r = await f.collect(); assert.equal(r.code, 0, `${JSON.stringify(retry)}: ${r.err}`);
      assert.equal(f.batches.length, i + 1); assert.equal(f.state().retry, undefined);
    }
    // A failure on top of a corrupt count starts from the first delay.
    f.add("next", [generation("one")]); f.refuse(true);
    f.writeState({ ...f.state(), retry: { failures: -4, failed_at: 1, retry_at: 2 } });
    assert.equal((await f.collect()).code, 1); assert.equal(f.state().retry.failures, 1);
    f.refuse(false);
    // A v6 checkpoint: read, its own delay dropped, and nothing accepted is sent again.
    const files = Object.fromEntries(Object.entries(f.state().files).map(([k, { stamp = null, sent }]) => [k, { stamp, sent, version: 6 }]));
    f.writeState({ files, upload_retry_at: Math.floor(now) + 3600 });
    f.batches.length = 0;
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual(f.batches.map(b => b.map(e => e.session_id)), [["next"]]);
    assert.ok(!("upload_retry_at" in f.state()));
  } finally { await f.close(); }
});

test("a locked or unreadable database is not an upload failure", async () => {
  const f = await scanFixture();
  try {
    f.add("ok", [generation("ok")]); f.add("busy", [generation("busy")]);
    fs.writeFileSync(path.join(f.dir, "broken.db"), "not a SQLite database");
    const setup = "import sqlite3\noriginal = m.read_database\ndef read(path, *args):\n if path.stem == 'busy': raise sqlite3.OperationalError('database is locked')\n return original(path, *args)\nm.read_database = read\n";
    const r = await f.collect(setup);
    assert.equal(r.code, 1); assert.match(r.err, /busy; retry on next run/); assert.match(r.err, /skipped until it changes/);
    assert.equal(f.state().retry, undefined);
    assert.equal((await f.collect()).code, 0); assert.equal(f.accepted.size, 2);
  } finally { await f.close(); }
});

test("network failures and rejected redirects stop the pass without sending a second source", async () => {
  const f = await scanFixture();
  try {
    f.add("first", [generation("one")]); f.add("second", [generation("two")]);
    for (const failure of ["urllib.error.URLError('offline')", "urllib.error.HTTPError('redacted', 302, 'redirect', {}, None)"]) {
      const setup = `import urllib.request, urllib.error\ndef fail(*args, **kwargs):\n raise ${failure}\nurllib.request.OpenerDirector.open = fail\n`;
      const result = await f.collect(setup);
      assert.equal(result.code, 1);
      assert.doesNotMatch(result.err, /next try in/);
      assert.equal(f.batches.length, 0);
      f.expire();
    }
  } finally { await f.close(); }
});


test("an actual HTTP redirect cannot forward the device bearer key", async () => {
  const f = await scanFixture();
  // Only a followed redirect reaches /api/ingest/antigravity with the key: test files run in
  // parallel, and a detached collector of another file may post to a
  // recycled port.
  let received = 0;
  const destination = http.createServer((request, response) => {
    if (request.url === "/api/ingest/antigravity" && request.headers.authorization === "Bearer test-key") received++;
    response.end('{}');
  });
  await new Promise(resolve => destination.listen(0, "127.0.0.1", resolve));
  const source = http.createServer((request, response) => {
    // 302: urllib follows it for a POST (as a GET, keeping Authorization);
    // it never follows a 307 POST, which would prove nothing.
    response.writeHead(302, { Location: `http://127.0.0.1:${destination.address().port}/api/ingest/antigravity` }); response.end();
  });
  await new Promise(resolve => source.listen(0, "127.0.0.1", resolve));
  try {
    f.add("redirect", [generation("one")]);
    const setup = `m.SERVER = 'http://127.0.0.1:${source.address().port}'\n`;
    assert.equal((await f.collect(setup)).code, 1);
    assert.equal(received, 0);
  } finally {
    await new Promise(resolve => source.close(resolve));
    await new Promise(resolve => destination.close(resolve));
    await f.close();
  }
});

test("a changed conversation re-sends only its new or grown responses", async () => {
  const f = await scanFixture();
  try {
    f.add("grow", [generation("a"), generation("b"), generation("c")]);
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual(f.batches.map(b => b.length), [3]);
    const db = new Database(path.join(f.dir, "grow.db"));
    db.prepare("UPDATE gen_metadata SET data=? WHERE idx=2").run(generation("b", { output: 90 }));
    db.prepare("INSERT INTO gen_metadata VALUES (4, ?)").run(generation("d"));
    db.close();
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual(f.batches[1].map(e => e.response_id).sort(), ["b", "d"]);
    assert.deepEqual(Object.values(f.state().files)[0].sent, { a: 50, b: 120, c: 50, d: 50 });
  } finally { await f.close(); }
});

// Counts the generations parsed by a pass (stderr: "parsed N").
const COUNT_PARSES = "import atexit, sys\ncount = [0]\nparse = m.parse\ndef counted(blob):\n count[0] += 1\n return parse(blob)\n" +
  "m.parse = counted\natexit.register(lambda: print('parsed', count[0], file=sys.stderr))\n";
const parsed = (r) => Number(r.err.match(/parsed (\d+)/)[1]);
const edit = (f, name, sql, ...values) => {
  const db = new Database(path.join(f.dir, name + ".db"));
  try { db.prepare(sql).run(...values); } finally { db.close(); }
};

test("a changed conversation parses only its new rows and the ones rewritten in place", async () => {
  const f = await scanFixture();
  try {
    const row = (i, output = 7) => generation1212(`r${i}`, { output, step: `s-${i}-`, request: `t-${i}` });
    f.add("long", Array.from({ length: 50 }, (_, i) => row(i)), Array.from({ length: 50 }, (_, i) => steps1212(`s-${i}-`, `r${i}`)));
    assert.equal(parsed(await f.collect(COUNT_PARSES)), 50);
    // One appended generation, and an old one rewritten with its final counts.
    edit(f, "long", "INSERT INTO steps VALUES (51, ?)", steps1212("new", "rnew"));
    edit(f, "long", "INSERT INTO gen_metadata VALUES (51, ?)", generation1212("rnew", { step: "new", request: "t-new" }));
    edit(f, "long", "UPDATE gen_metadata SET data=? WHERE idx=4", row(3, 90));
    const second = await f.collect(COUNT_PARSES);
    assert.equal(second.code, 0, second.err);
    // The rewritten row's step is only looked up in rows that mention it.
    assert.equal(parsed(second), 2);
    assert.deepEqual(f.batches[1].map(e => e.response_id).sort(), ["r3", "rnew"]);
    assert.equal(f.accepted.get("long:r3").usage.output_tokens, 90);
    // Rewritten again, to another response: the row is new, its old response stays counted.
    edit(f, "long", "UPDATE gen_metadata SET data=? WHERE idx=1", generation("other"));
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual(f.batches[2].map(e => e.response_id), ["other"]);
    assert.equal(f.accepted.size, 52);
    // Damaged digests: every row is read again, nothing is sent twice.
    const saved = f.state(), name = Object.keys(saved.files)[0];
    for (const rows of ["not base64!", "AAAA", 5, undefined]) {
      f.writeState({ files: { [name]: { ...saved.files[name], stamp: null, rows } } });
      assert.equal(parsed(await f.collect(COUNT_PARSES)), 51);
    }
    assert.equal(f.batches.length, 3);
  } finally { await f.close(); }
});

test("rows not settled yet are read again: undated ones, future ones, partly accepted conversations", async () => {
  const f = await scanFixture();
  try {
    f.add("later", [generation("dated"), generation("undated", { when: null, step: "s", bot: "b" }),
      generation("future", { when: Math.floor(Date.now() / 1000) + 3600 })]);
    assert.match((await f.collect()).err, /2 metadata rows unavailable/);
    assert.deepEqual([...f.accepted.keys()], ["later:dated"]);
    // Neither generation row changes: a step appears, and the clock moves on.
    edit(f, "later", "INSERT INTO steps VALUES (1, ?)", Buffer.concat([bytes(1, stamp(WHEN)), bytes(12, "s"), bytes(9, bytes(7, "b"))]));
    assert.equal((await f.collect("real_time = time.time\ntime.time = lambda: real_time() + 7200\n")).code, 0);
    assert.deepEqual([...f.accepted.keys()].sort(), ["later:dated", "later:future", "later:undated"]);
    // A refused row has no digest: it is read and sent again.
    edit(f, "later", "INSERT INTO gen_metadata VALUES (4, ?)", generation("refused"));
    f.refuse(true); assert.equal((await f.collect()).code, 1);
    edit(f, "later", "INSERT INTO gen_metadata VALUES (5, ?)", generation("next"));
    f.refuse(false); f.expire(); assert.equal((await f.collect()).code, 0);
    assert.deepEqual(f.batches.at(-1).map(e => e.response_id), ["refused", "next"]);
  } finally { await f.close(); }
});

test("a new row sharing its step with a row not read again stays undated", async () => {
  const f = await scanFixture();
  try {
    const shared = (id) => generation1212(id, { step: "shared", useRequestId: true });
    f.add("shared", [shared("first")], [Buffer.concat([bytes(1, stamp(WHEN)), bytes(12, "shared")])]);
    assert.equal((await f.collect()).code, 0);
    edit(f, "shared", "INSERT INTO gen_metadata VALUES (2, ?)", shared("second"));
    assert.match((await f.collect()).err, /1 metadata rows unavailable/);
    assert.deepEqual([...f.accepted.keys()], ["shared:first"]);
  } finally { await f.close(); }
});

test("many small conversations share requests within the server's row and body limits", async () => {
  const f = await scanFixture();
  try {
    for (let i = 0; i < 30; i++) f.add(`c${i}`, Array.from({ length: 10 }, (_, j) => generation(`r${j}`)));
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual(f.batches.map(b => b.length), [300], "one request for 30 databases");
    assert.equal(f.accepted.size, 300);
    assert.ok(Object.values(f.state().files).every(e => e.stamp && Object.keys(e.sent).length === 10));
    // Longest ids and a long model: the body, not the row count, is the limit.
    // (A long file name would pass Windows' 260-character path limit.)
    const long = (i) => `${i}`.padEnd(200, "x");
    f.add("wide", Array.from({ length: 900 }, (_, i) => generation(long(i), { model: "m".repeat(300) })));
    f.batches.length = 0;
    assert.equal((await f.collect()).code, 0);
    assert.ok(f.batches.length > 1, "900 rows are split by size, below the 1,000-row limit");
    assert.equal(f.batches.flat().length, 900);
    for (const b of f.batches) assert.ok(JSON.stringify({ messages: b }).length < 230 * 1024);
  } finally { await f.close(); }
});

test("a refusal midway completes only the databases accepted in full; the rest is sent once", async () => {
  const f = await scanFixture();
  try {
    for (const name of ["a", "b", "c", "d"]) f.add(name, Array.from({ length: 4 }, (_, i) => generation(`${name}${i}`)));
    // Requests of 6 rows: a+b, b+c, c+d. The second one is refused.
    const batch = "m.MAX_BATCH_ROWS = 6\n";
    const refuse = batch + "upload = m.upload\ncalls = [0]\ndef second(*args):\n calls[0] += 1\n if calls[0] == 2: raise OSError('refused')\n return upload(*args)\nm.upload = second\n";
    assert.equal((await f.collect(refuse)).code, 1);
    assert.deepEqual(f.batches.map(b => b.map(e => e.response_id)), [["a0", "a1", "a2", "a3", "b0", "b1"]]);
    const entries = Object.values(f.state().files);
    const holding = (id) => entries.find(e => id in e.sent);
    assert.ok(holding("a0").stamp && holding("a0").rows);
    assert.deepEqual(Object.keys(holding("b0").sent), ["b0", "b1"]);
    assert.ok(!holding("b0").stamp && !holding("b0").rows, "b is not complete");
    assert.equal(entries.filter(e => e.stamp).length, 1);
    f.expire();
    assert.equal((await f.collect(batch)).code, 0);
    assert.deepEqual(f.batches.map(b => b.length), [6, 6, 4]);
    assert.equal(new Set(f.batches.flat().map(e => e.response_id)).size, 16, "no response lost or sent twice");
    const calls = f.batches.length;
    assert.equal((await f.collect(batch)).code, 0); assert.equal(f.batches.length, calls);
  } finally { await f.close(); }
});

test("a source that fails unexpectedly does not hold back the pending rows of the others", async () => {
  const f = await scanFixture();
  try {
    f.add("a", [generation("one")]); f.add("b", [generation("two")]);
    const setup = "original = m.file_stamp\ndef denied(path):\n if path.stem == 'b': raise PermissionError('denied')\n return original(path)\nm.file_stamp = denied\n";
    assert.equal((await f.collect(setup)).code, 1);
    assert.deepEqual([...f.accepted.keys()], ["a:one"]);
    assert.equal((await f.collect(setup)).code, 1); assert.equal(f.batches.length, 1, "and they are recorded");
    assert.equal((await f.collect()).code, 0); assert.equal(f.accepted.size, 2);
  } finally { await f.close(); }
});

test("an answer sent a byte at a time fails at the total deadline; the next run sends the backlog", async () => {
  const f = await scanFixture();
  const timers = [];
  const drip = (response) => timers.push(setInterval(() => response.write(" "), 50));
  const servers = [
    // The body, the headers and an error answer (read for its update hint), each one never ending.
    http.createServer((request, response) => { request.resume(); response.writeHead(200, { "content-length": "1000000" }); drip(response); }),
    net.createServer((socket) => { socket.on("error", () => {}); socket.write("HTTP/1.1 200 OK\r\nX-Drip: "); timers.push(setInterval(() => socket.write("x"), 50)); }),
    http.createServer((request, response) => { request.resume(); response.writeHead(426, { "content-length": "60000" }); drip(response); }),
  ];
  try {
    f.add("drip", [generation("one")]);
    for (const server of servers) {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      const setup = `m.SERVER = 'http://127.0.0.1:${server.address().port}'\nm.UPLOAD_DEADLINE = 1.5\n`;
      const started = Date.now();
      const result = await f.collect(setup);
      assert.equal(result.code, 1); assert.match(result.err, /TimeoutError: no complete answer/);
      assert.ok(Date.now() - started < 20000, "well before the 30 s socket timeout");
    }
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual([...f.accepted.keys()], ["drip:one"]);
  } finally {
    timers.forEach(clearInterval);
    for (const server of servers) { server.closeAllConnections?.(); server.close(); }
    await f.close();
  }
});

test("locked databases share one waiting budget; the others are still collected", async () => {
  const f = await scanFixture();
  const holders = [];
  try {
    for (const name of ["a", "b", "c", "d", "e"]) f.add(name, [generation(name)]);
    for (const name of ["a", "b", "c", "d"]) {
      const db = new Database(path.join(f.dir, name + ".db")); db.exec("BEGIN EXCLUSIVE"); holders.push(db);
    }
    // Reports how long the pass waited for locks, whatever the machine's load.
    const setup = "import atexit, sys\nm.BUSY_WAIT = 1\nwaited = [0]\nbegin = m.begin\n" +
      "def timed(*args):\n t = time.monotonic()\n try: return begin(*args)\n finally: waited[0] += time.monotonic() - t\n" +
      "m.begin = timed\natexit.register(lambda: print('waited', waited[0], file=sys.stderr))\n";
    const r = await f.collect(setup);
    assert.equal(r.code, 1);
    assert.equal(r.err.match(/busy; retry on next run/g).length, 4);
    const waited = Number(r.err.match(/waited ([\d.]+)/)[1]);
    assert.ok(waited >= 0.8 && waited < 2.5, `${waited} s for four locked databases, 1 s budget`);
    assert.deepEqual([...f.accepted.keys()], ["e:e"]);
    for (const db of holders.splice(0)) db.close();
    assert.equal((await f.collect()).code, 0);
    assert.deepEqual([...f.accepted.keys()].sort(), ["a:a", "b:b", "c:c", "d:d", "e:e"]);
  } finally { for (const db of holders) db.close(); await f.close(); }
});

test("a database released within the budget is read in the same pass", async () => {
  const f = await scanFixture();
  let holder;
  try {
    f.add("brief", [generation("brief")]);
    holder = new Database(path.join(f.dir, "brief.db")); holder.exec("BEGIN EXCLUSIVE");
    const flag = path.join(f.home, "waiting");
    const setup = `begin = m.begin\ndef announced(*args):\n open(${JSON.stringify(flag)}, 'w').close()\n return begin(*args)\nm.begin = announced\nm.BUSY_WAIT = 30\n`;
    const pass = f.collect(setup);
    for (let i = 0; i < 300 && !fs.existsSync(flag); i++) await new Promise(resolve => setTimeout(resolve, 50));
    await new Promise(resolve => setTimeout(resolve, 300));
    holder.close(); holder = null;
    assert.equal((await pass).code, 0);
    assert.deepEqual([...f.accepted.keys()], ["brief:brief"]);
  } finally { holder?.close(); await f.close(); }
});

test("malformed checkpoints start over instead of failing every run", async () => {
  const f = await scanFixture();
  try {
    f.add("state", [generation("one")]);
    assert.equal((await f.collect()).code, 0);
    const name = Object.keys(f.state().files)[0];
    for (const files of ["not an object", { [name]: 5 }, { [name]: { stamp: null, sent: { one: "x" } } }]) {
      f.writeState({ ...f.state(), files });
      const r = await f.collect(); assert.equal(r.code, 0, r.err);
      assert.equal(f.batches.at(-1)[0].response_id, "one", "the conversation is replayed");
      assert.deepEqual(Object.values(f.state().files)[0].sent, { one: 50 });
    }
  } finally { await f.close(); }
});

test("checkpoints are kept per server and key; the single-target shape of this target carries over", async () => {
  const f = await scanFixture();
  const sent = () => f.batches.splice(0).flat().map(e => e.response_id).sort();
  const collect = async (setup) => { const r = await f.collect(setup); assert.equal(r.code, 0, r.err); return sent(); };
  try {
    f.add("conv", [generation("one"), generation("two")]);
    assert.deepEqual(await collect(), ["one", "two"]);
    assert.deepEqual(await collect(), [], "an unchanged target sends nothing again");
    assert.deepEqual(await collect("m.KEY = 'other-key'\n"), ["one", "two"], "a new key gets the whole history");
    assert.deepEqual(await collect(`m.SERVER = ${JSON.stringify(f.env.AI_ACTIVITY_URL + "/")}\n`), [],
      "switching back resumes, whatever the trailing slash");
    assert.ok(!f.raw().includes("test-key") && !f.raw().includes("other-key"), "never the key");
    // Before targets, the file held one target: {"scope": sha256(url + "\n" + key), ...checkpoints}.
    const scope = createHash("sha256").update(`${f.env.AI_ACTIVITY_URL}\ntest-key`).digest("hex");
    f.writeFile({ scope, ...f.state() });
    assert.deepEqual(await collect(), [], "this target's checkpoints carry over");
    assert.deepEqual(Object.keys(JSON.parse(f.raw())), ["targets"]);
    f.writeFile({ scope: "0".repeat(64), ...f.state() });
    assert.deepEqual(await collect(), ["one", "two"], "another target's are dropped");
  } finally { await f.close(); }
});

test("unopenable databases are skipped until they change; busy ones fail the run and are retried",
  { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const f = await scanFixture();
    // A WAL database in a read-only directory cannot get its -shm file: permanent.
    const ide = path.join(f.home, ".gemini", "antigravity-ide", "conversations");
    try {
      fs.mkdirSync(ide, { recursive: true });
      const db = new Database(path.join(ide, "readonly.db")); db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
      db.prepare("INSERT INTO gen_metadata VALUES (1, ?)").run(generation("ro")); db.close();
      fs.chmodSync(ide, 0o555);
      f.add("ok", [generation("ok")]);
      const first = await f.collect(); assert.equal(first.code, 0, first.err);
      assert.match(first.err, /conversation database skipped until it changes/);
      assert.deepEqual([...f.accepted.keys()], ["ok:ok"]);
      assert.doesNotMatch((await f.collect()).err, /skipped/);
      const busy = "import sqlite3\nm.read_database = lambda *args: (_ for _ in ()).throw(sqlite3.OperationalError('database is locked'))\n";
      f.add("later", [generation("later")]);
      const locked = await f.collect(busy); assert.equal(locked.code, 1); assert.match(locked.err, /busy; retry on next run/);
      assert.equal((await f.collect()).code, 0); assert.ok(f.accepted.has("later:later"));
    } finally { fs.chmodSync(ide, 0o755); await f.close(); }
  });

test("stamps change with the SQLite change counter and WAL salts, not only size and times", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-stamp-"));
  try {
    const file = path.join(home, "stamp.db"), script = path.join(home, "stamp.py");
    const db = new Database(file); db.pragma("journal_mode = WAL"); db.exec("CREATE TABLE t(x)");
    fs.writeFileSync(script, `import importlib.util, json, pathlib, sys\nspec = importlib.util.spec_from_file_location('collector', ${JSON.stringify(SCRIPT)})\n` +
      `m = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nprint(json.dumps(m.file_stamp(pathlib.Path(${JSON.stringify(file)}))))\n`);
    const stamp = async () => JSON.parse((await run({}, [], "", null, script)).out);
    const [main, wal] = await stamp();
    assert.equal(main[4], fs.readFileSync(file).subarray(24, 28).toString("hex"));
    assert.equal(wal[4], fs.readFileSync(file + "-wal").subarray(16, 24).toString("hex"));
    db.close();
    assert.equal((await stamp())[1], null, "a missing WAL has no stamp");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
