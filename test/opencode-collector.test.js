// Runs the OpenCode collector (collectors/opencode.py) through its plugin
// (collectors/opencode-plugin.js), installed as README.md says, against a
// real server, with a fake OpenCode database in a temporary HOME.
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, describe, before, beforeEach, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { startServer, req, newDevice, asNewClient, processesGone, tempHome, targetOffsets, collectorTarget, recordingServer } from "./helpers.js";

const SCRIPT = fs.readFileSync(new URL("../collectors/opencode.py", import.meta.url), "utf8");
const PLUGIN = fs.readFileSync(new URL("../collectors/opencode-plugin.js", import.meta.url), "utf8");

const START = Date.now() - 3600 * 1000;
let seq = 0;
async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("OpenCode collector (plugin from README.md)", () => {
  let srv, key, home, db, hooks;
  const summary = async () => (await req(srv.base, "GET", "/api/u/admin/summary?tool=opencode", { headers: asNewClient() })).json.total;
  const configDir = () => path.join(home, ".config", "opencode");
  const install = (server, k = key) => fs.writeFileSync(path.join(configDir(), "ai-activity-opencode.py"),
    SCRIPT.replace("<server>", server).replace("<device key>", k));
  const statePath = () => path.join(home, ".cache", "ai-activity", "opencode.json");
  /** The offsets of the test server and key, and the whole file. */
  const state = () => targetOffsets(statePath(), srv.base, key) ?? {};
  const saved = () => fs.readFileSync(statePath(), "utf8");
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_root" } } });

  /**
   * The plugin spawns the collector detached (unref'd), so an idle's upload
   * ends after its event handler returned. Wait until no run is left: one
   * still going would otherwise read what the next test appends. The script
   * path (in this test's HOME) is on its command line from the spawn on,
   * before python takes its lock; processesGone also covers the plugin
   * starting its next run when one exits.
   */
  async function collectorsDone() {
    assert.ok(await processesGone(home), "a detached collector from an earlier idle is still running");
  }

  function session(id, parent = null) {
    db.prepare("INSERT INTO session (id, parent_id, title, directory) VALUES (?, ?, 'secret title', '/secret/path')").run(id, parent);
  }
  /** One message as OpenCode 1.18 stores it: reasoning apart from output, counted in total. */
  function message(id, sessionId, tokens, { role = "assistant", completed = true, provider = "anthropic", model = "claude-sonnet-5", updated = Date.now() } = {}) {
    const t = START + 1000 * seq++;
    const total = tokens && tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
    const data = role === "user"
      ? { role, time: { created: t }, summary: { title: "secret prompt" } }
      : { role, providerID: provider, modelID: model, cost: 0.1, path: { cwd: "/secret/path" },
          time: completed ? { created: t - 500, completed: t } : { created: t - 500 },
          tokens: tokens ? { total, ...tokens } : undefined };
    db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET time_updated = excluded.time_updated, data = excluded.data`)
      .run(id, sessionId, t - 500, updated, JSON.stringify(data));
  }
  const tok = (input, output, reasoning = 0, read = 0, write = 0) => ({ input, output, reasoning, cache: { read, write } });

  before(async () => {
    srv = await startServer();
    key = (await newDevice(srv.base, "opencode-collector")).key;
    home = tempHome("ai-activity-opencode-");
    // The plugin runs inside OpenCode and spawns the collector with its
    // environment. POSIX TZ (Windows reads it too): UTC+5:30. The installed
    // copy says where to send.
    Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_DATA_HOME: "", OPENCODE_DB: "", TZ: "IST-5:30" });
    delete process.env.AI_ACTIVITY_URL;
    delete process.env.AI_ACTIVITY_KEY;
    fs.mkdirSync(path.join(configDir(), "plugins"), { recursive: true });
    fs.mkdirSync(path.join(home, ".local", "share", "opencode"), { recursive: true });
    db = new Database(path.join(home, ".local", "share", "opencode", "opencode.db"));
    db.pragma("journal_mode = WAL"); // like OpenCode: the collector reads while it writes
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, title text NOT NULL, directory text NOT NULL);
      CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL,
        time_updated integer NOT NULL, data text NOT NULL);
      CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, data text NOT NULL);`);
    session("ses_root");
    session("ses_sub", "ses_root");
    session("ses_subsub", "ses_sub");
    session("ses_other");
    message("msg_u1", "ses_root", null, { role: "user" });
    db.prepare("INSERT INTO part VALUES ('prt_1', 'msg_u1', 'ses_root', ?)").run(JSON.stringify({ type: "text", text: "secret prompt" }));
    message("msg_a1", "ses_root", tok(325, 1241, 10, 26353));
    message("msg_a2", "ses_sub", tok(100, 50, 0, 900, 20));
    message("msg_a3", "ses_subsub", tok(10, 5));
    message("msg_a4", "ses_other", tok(7, 3), { provider: "openai", model: "gpt-6-astra" });
    message("msg_empty", "ses_other", tok(0, 0));
    message("msg_errored", "ses_other", undefined);
  });
  after(async () => {
    try {
      await collectorsDone();
    } finally {
      // Clean up even if a collector is stuck, so its failure is the one reported.
      db.close();
      await srv.stop();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  // A detached upload ends after its idle handler returned: never let one
  // read what the next test appends.
  beforeEach(() => collectorsDone());

  test("the plugin sends every message once when OpenCode starts", async () => {
    install(srv.base);
    const plugin = path.join(configDir(), "plugins", "ai-activity.js");
    fs.writeFileSync(plugin, PLUGIN);
    hooks = await (await import(pathToFileURL(plugin).href)).default.server({});
    assert.ok(await waitFor(async () => (await summary()).events === 4), "4 messages stored");
    const t = await summary();
    assert.equal(t.tokens, 27929 + 1070 + 15 + 10);
    assert.deepEqual(t.by_model.map((x) => x.name).sort(), ["anthropic/claude-sonnet-5", "openai/gpt-6-astra"]);
    // Subagent sessions count as their root conversation.
    assert.equal(t.sessions, 2);
    const s = (await req(srv.base, "GET", "/api/u/admin/sessions?tool=opencode")).json.sessions;
    assert.deepEqual(s.map((x) => x.session_id).sort(), ["ses_other", "ses_root"]);
    assert.equal(s.find((x) => x.session_id === "ses_root").events, 3);
    const server = new Database(srv.dbPath, { readonly: true });
    const offsets = server.prepare("SELECT DISTINCT utc_offset_min AS o FROM usage_events").all().map((r) => r.o);
    server.close();
    assert.deepEqual(offsets, [330]);
  });

  test("an idle session sends only what changed, and final counts replace a partial message", async () => {
    assert.ok(await waitFor(() => fs.existsSync(statePath())), "the first upload saved its state");
    const before = await summary();
    message("msg_a5", "ses_root", tok(40, 2), { completed: false });
    await idle();
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    assert.equal((await summary()).tokens - before.tokens, 42);
    message("msg_a5", "ses_root", tok(40, 60, 8));
    await idle();
    assert.ok(await waitFor(async () => (await summary()).tokens - before.tokens === 108));
    assert.equal((await summary()).events, before.events + 1);
  });

  test("nothing is lost while the server is down", async () => {
    // The collector saves its state after the server answered: wait for the
    // last message sent before snapshotting it.
    const latest = db.prepare("SELECT MAX(time_updated) AS t FROM message").get().t;
    assert.ok(await waitFor(() => Object.values(state()).includes(latest)), "the state reaches the last message sent");
    const before = await summary();
    const offsets = state();
    message("msg_a6", "ses_other", tok(100, 5));
    install("http://127.0.0.1:9");
    try {
      await idle();
      // The failed run saves its back-off only: wait until it released the
      // lock, then the unchanged offsets mean something.
      await collectorsDone();
      assert.deepEqual(state(), offsets);
      assert.deepEqual(Object.keys(targetOffsets(statePath(), "http://127.0.0.1:9", key)), ["retry"]);
    } finally {
      install(srv.base); // a failure here must not leave later runs on a dead server
    }
    // Idle twice at once: the plugin runs the collector again after, nothing is sent twice.
    await Promise.all([idle(), idle()]);
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
    // The events show up before the coalesced second run finished.
    await collectorsDone();
    assert.equal((await summary()).tokens - before.tokens, 105);
  });

  test("a redirect cannot forward the device bearer key", async () => {
    const before = await summary();
    const offsets = state();
    message("msg_redirect", "ses_root", tok(20, 2));
    let received = 0;
    const destination = http.createServer((request, response) => {
      if (request.url === "/api/ingest/opencode" && request.headers.authorization === `Bearer ${key}`) received++;
      response.end("{}");
    });
    await new Promise((resolve) => destination.listen(0, "127.0.0.1", resolve));
    let redirectStatus = 302;
    let redirected = 0;
    const source = http.createServer((request, response) => {
      redirected++;
      response.writeHead(redirectStatus, { Location: `http://127.0.0.1:${destination.address().port}/api/ingest/opencode` });
      response.end();
    });
    await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${source.address().port}`;
      install(base);
      for (redirectStatus of [301, 302, 303, 307, 308]) {
        redirected = 0;
        await idle();
        await collectorsDone();
        assert.equal(redirected, 1, `${redirectStatus} was answered`);
        assert.equal(received, 0, `${redirectStatus} must not forward the key`);
        assert.deepEqual(state(), offsets);
        assert.deepEqual(Object.keys(targetOffsets(statePath(), base, key)), ["retry"], `${redirectStatus} must not advance offsets`);
        // A redirect is a failure too: drop its back-off for the next status.
        const file = JSON.parse(saved());
        delete file.targets[collectorTarget(base, key)];
        fs.writeFileSync(statePath(), JSON.stringify(file));
      }
    } finally {
      install(srv.base);
      await new Promise((resolve) => source.close(resolve));
      await new Promise((resolve) => destination.close(resolve));
    }
    await idle();
    assert.ok(await waitFor(async () => (await summary()).events === before.events + 1));
  });

  test("offsets are kept per server and key: a new one gets the whole history, an earlier one resumes", async () => {
    const rec = await recordingServer();
    const refresh = async (base, k) => {
      install(base, k);
      await idle();
      await collectorsDone();
      return new Set(rec.take().map((m) => m.message_id));
    };
    const all = new Set(db.prepare("SELECT id FROM message WHERE json_extract(data, '$.role') = 'assistant' AND id NOT IN ('msg_empty', 'msg_errored')").all().map((r) => r.id));
    try {
      assert.deepEqual(await refresh(rec.base), all, "a new server gets the whole history");
      assert.equal((await refresh(rec.base)).size, 0, "an unchanged target sends nothing again");
      assert.deepEqual(await refresh(rec.base, "ak_other"), all, "a new key gets the whole history");
      assert.equal((await refresh(rec.base)).size, 0, "switching back resumes where it was");
      assert.ok(!saved().includes(key) && !saved().includes("ak_other"), "never the key");
      // Offsets from before targets belong to an unknown server: all is sent again.
      fs.writeFileSync(statePath(), JSON.stringify(state()));
      assert.deepEqual(await refresh(rec.base), all, "the old shape is dropped");
      assert.deepEqual(Object.keys(JSON.parse(saved())), ["targets"]);
    } finally {
      install(srv.base);
      await rec.close();
    }
  });

  test("runs start at the saved millisecond: its accepted messages are not sent again, a new or changed one is", async () => {
    const rec = await recordingServer();
    const refresh = async () => {
      install(rec.base);
      await idle();
      await collectorsDone();
      return rec.take().map((m) => `${m.message_id}:${m.usage.output_tokens}`);
    };
    // After everything else, so the saved millisecond is this one.
    const at = db.prepare("SELECT MAX(time_updated) AS t FROM message").get().t + 10_000;
    try {
      assert.ok((await refresh()).length > 4, "a new server gets the whole history");
      message("msg_same_1", "ses_root", tok(5, 7), { updated: at });
      assert.deepEqual(await refresh(), ["msg_same_1:7"]);
      assert.deepEqual(await refresh(), [], "nothing new, nothing sent");
      message("msg_same_2", "ses_root", tok(5, 9), { updated: at });
      assert.deepEqual(await refresh(), ["msg_same_2:9"], "another message of the same millisecond is not missed");
      message("msg_same_1", "ses_root", tok(5, 11), { updated: at });
      assert.deepEqual(await refresh(), ["msg_same_1:11"], "a changed message of the same millisecond is sent again");
      assert.deepEqual(await refresh(), []);
      // State saved by version 2 has no accepted list: its last message comes once more.
      const file = JSON.parse(saved());
      for (const offsets of Object.values(file.targets)) for (const k of Object.keys(offsets)) if (k.startsWith("sent ")) delete offsets[k];
      fs.writeFileSync(statePath(), JSON.stringify(file));
      assert.deepEqual((await refresh()).sort(), ["msg_same_1:11", "msg_same_2:9"]);
      assert.deepEqual(await refresh(), []);
    } finally {
      install(srv.base);
      await rec.close();
    }
  });

  test("a session's root is found through any depth of subagents, and a cycle ends", async () => {
    const rec = await recordingServer();
    try {
      for (let i = 0; i < 300; i++) session(`chain_${i}`, i ? `chain_${i - 1}` : null);
      session("cycle_a", "cycle_b");
      session("cycle_b", "cycle_a");
      message("msg_deep", "chain_299", tok(1, 1));
      message("msg_mid", "chain_150", tok(1, 2));
      message("msg_cycle_a", "cycle_a", tok(1, 3));
      message("msg_cycle_b", "cycle_b", tok(1, 4));
      install(rec.base);
      await idle();
      await collectorsDone();
      const sent = new Map(rec.take().map((m) => [m.message_id, m.session_id]));
      assert.equal(sent.get("msg_deep"), "chain_0");
      assert.equal(sent.get("msg_mid"), "chain_0");
      assert.equal(sent.get("msg_cycle_a"), "cycle_a");
      assert.equal(sent.get("msg_cycle_b"), "cycle_b");
    } finally {
      install(srv.base);
      await rec.close();
    }
  });

  test("no prompt, reply, title or path is read", () => {
    const query = SCRIPT.match(/QUERY = """([\s\S]*?)"""/)[1];
    assert.ok(!/\bpart\b|summary|text|title|path|cwd/.test(query));
    assert.ok(!/SELECT[^"]*\b(title|directory)\b/.test(SCRIPT));
  });
});

// Issue #331: after a failed upload, runs stop before reading the database
// until the back-off passed. Run in the foreground, as by hand or from cron.
describe("OpenCode collector: back-off after a failed upload", () => {
  const PYTHON = process.platform === "win32" ? "python" : "python3";
  const COLLECTOR = fileURLToPath(new URL("../collectors/opencode.py", import.meta.url));
  const KEY = "ak_backoff";
  const DAY = 86400;
  const now = () => Date.now() / 1000;
  let home, file, base, server, requests, received, answer;

  function database(messages) {
    const db = new Database(file);
    db.exec(`CREATE TABLE IF NOT EXISTS session (id text PRIMARY KEY, parent_id text);
      CREATE TABLE IF NOT EXISTS message (id text PRIMARY KEY, session_id text, time_updated integer, data text)`);
    for (const [id, updated] of messages) {
      db.prepare("INSERT INTO message VALUES (?, 'ses', ?, ?)").run(id, updated, JSON.stringify({ role: "assistant",
        providerID: "anthropic", modelID: "claude-sonnet-5", time: { completed: updated }, tokens: { input: 1, output: 1 } }));
    }
    db.close();
  }
  const statePath = () => path.join(home, ".cache", "ai-activity", "opencode.json");
  const state = (url = base) => targetOffsets(statePath(), url, KEY);
  /** Rewrites this target's back-off, e.g. to one that has passed. */
  function setRetry(retry) {
    const all = JSON.parse(fs.readFileSync(statePath(), "utf8"));
    all.targets[collectorTarget(base, KEY)].retry = retry;
    fs.writeFileSync(statePath(), JSON.stringify(all));
  }
  const pass = () => setRetry({ ...state().retry, failed_at: now() - 2 * DAY, retry_at: now() - 1 });
  const run = (env = {}) => new Promise((resolve) => {
    execFile(PYTHON, [COLLECTOR], { windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home, OPENCODE_DB: file,
      AI_ACTIVITY_URL: base, AI_ACTIVITY_KEY: KEY, ...env } }, (error, _stdout, stderr) => resolve({ code: error ? error.code : 0, stderr }));
  });
  /** A run that makes one request and fails; the delay it saved. */
  async function fails(message) {
    const before = requests;
    const r = await run();
    assert.equal(r.code, 1);
    assert.match(r.stderr, message);
    assert.equal(requests, before + 1, "one request");
    const { failed_at: failed, retry_at: until } = state().retry;
    assert.ok(Math.abs(failed - now()) < 30);
    return until - failed;
  }
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.01, `${actual} s, expected ${expected}`);

  /**
   * A run that stops at the back-off: no request, and it says so. OPENCODE_DB
   * is a file SQLite cannot read, so one that got to the database would fail
   * with another message.
   */
  async function isDeferred() {
    const garbage = path.join(home, "garbage.db");
    fs.writeFileSync(garbage, "not a database, ".repeat(100));
    const before = requests;
    const saved = fs.readFileSync(statePath(), "utf8");
    const r = await run({ OPENCODE_DB: garbage });
    assert.equal(r.code, 1, "never a silent success");
    assert.match(r.stderr, /the last upload failed; next try in \d+ s/);
    assert.equal(requests, before);
    assert.equal(fs.readFileSync(statePath(), "utf8"), saved, "a skipped run neither extends nor clears it");
  }

  beforeEach(async () => {
    home = tempHome("ai-activity-opencode-backoff-");
    file = path.join(home, "opencode.db");
    database([["msg_1", START], ["msg_2", START + 1]]);
    requests = 0;
    received = [];
    answer = () => [200];
    server = http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const [status, headers] = answer(++requests);
      if (status === 200) received.push(...JSON.parse(body).messages.map((m) => m.message_id));
      response.writeHead(status, headers);
      response.end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("5xx: 30 s, doubling to 15 minutes, then everything is sent once and the back-off is cleared", async () => {
    answer = () => [500];
    for (const expected of [30, 60, 120, 240, 480, 900, 900]) {
      near(await fails(/HTTP Error 500/), expected);
      assert.deepEqual(Object.keys(state()), ["retry"], "no progress saved");
      if (expected === 30) await isDeferred();
      pass();
    }
    answer = () => [200];
    assert.equal((await run()).code, 0);
    assert.deepEqual(received, ["msg_1", "msg_2"]);
    assert.equal(state().retry, undefined);
    assert.equal((await run()).code, 0);
    assert.deepEqual(received, ["msg_1", "msg_2"], "nothing twice");
    database([["msg_3", START + 2]]);
    answer = () => [500];
    near(await fails(/HTTP Error 500/), 30); // starts over after a success
  });

  test("429 without Retry-After, or with an invalid or shorter one, backs off for 30 s", async () => {
    for (const value of [undefined, "", "soon", "-5", "1e9", "nan", "7", new Date(Date.now() - 60_000).toUTCString()]) {
      answer = () => [429, value === undefined ? {} : { "retry-after": value }];
      near(await fails(/HTTP Error 429/), 30);
      await isDeferred();
      fs.rmSync(statePath());
    }
  });

  test("a longer Retry-After is honored, in seconds or as a date, for at most a day", async () => {
    for (const [status, value, expected] of [[429, "45", 45], [503, "3600", 3600], [429, "99999999999", DAY]]) {
      answer = () => [status, { "retry-after": value }];
      near(await fails(new RegExp(`HTTP Error ${status}`)), expected);
      await isDeferred();
      fs.rmSync(statePath());
    }
    answer = () => [429, { "retry-after": new Date(Date.now() + 1800_000).toUTCString() }];
    const delay = await fails(/HTTP Error 429/);
    assert.ok(delay > 1700 && delay <= 1800, `${delay} s`);
    // It does not count as more than one failure.
    pass();
    answer = () => [429];
    near(await fails(/HTTP Error 429/), 60);
  });

  test("connection refused backs off for that server only", async () => {
    const dead = "http://127.0.0.1:9";
    const r = await run({ AI_ACTIVITY_URL: dead });
    assert.equal(r.code, 1);
    const { failed_at: failed, retry_at: until, failures } = state(dead).retry;
    near(until - failed, 30);
    assert.equal(failures, 1);
    assert.match((await run({ AI_ACTIVITY_URL: dead })).stderr, /next try in/);
    assert.equal((await run()).code, 0, "another server is not held up");
    assert.deepEqual(received, ["msg_1", "msg_2"]);
    assert.equal(state(dead).retry.failures, 1, "and its success clears only its own");
  });

  test("a failure after accepted batches keeps their progress", async () => {
    const ids = Array.from({ length: 500 }, (_, i) => `msg_more_${i}`);
    database(ids.map((id, i) => [id, START + 10 + i]));
    answer = (n) => [n === 1 ? 200 : 503];
    assert.equal((await run()).code, 1);
    assert.equal(received.length, 400);
    assert.equal(state()[file], START + 10 + 397);
    near(state().retry.retry_at - state().retry.failed_at, 30);
    await isDeferred();
    pass();
    answer = () => [200];
    assert.equal((await run()).code, 0);
    assert.deepEqual(received, ["msg_1", "msg_2", ...ids], "each message once, in order");
  });

  test("a database that cannot be read is not a failed upload", async () => {
    fs.writeFileSync(file, "not a database, ".repeat(100));
    const r = await run();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not a database/);
    assert.ok(!fs.existsSync(statePath()));
  });

  test("a corrupt or future back-off blocks nothing, and deleting the file clears a valid one", async () => {
    answer = () => [500];
    await fails(/HTTP Error 500/);
    const t = now();
    const bad = [null, 7, "x", [], {}, { retry_at: t + 60 }, { failed_at: t }, { failed_at: "0", retry_at: "9" },
      { failed_at: true, retry_at: t + 60 }, { failed_at: null, retry_at: t + 60 }, { failed_at: t, retry_at: t + 10 * DAY },
      // The clock moved back since: the failure is in the future.
      { failed_at: t + 3600, retry_at: t + 3630, failures: 1 }];
    for (const retry of bad) {
      setRetry(retry);
      near(await fails(/HTTP Error 500/), retry?.failures === 1 ? 60 : 30);
    }
    for (const failures of [-3, 1.5, "9", null, true]) {
      setRetry({ failed_at: t - 60, retry_at: t - 30, failures });
      near(await fails(/HTTP Error 500/), 30);
    }
    setRetry({ failed_at: t - 60, retry_at: t - 30, failures: 1e15 });
    near(await fails(/HTTP Error 500/), 900);
    // NaN, Infinity and huge integers are JSON to Python.
    for (const value of ["NaN", "Infinity", "-Infinity", "1" + "0".repeat(400), "-1" + "0".repeat(400)]) {
      for (const [failed, until] of [[value, value], [String(t - 1), value], [value, String(t - 1)]]) {
        fs.writeFileSync(statePath(), `{"targets": {"${collectorTarget(base, KEY)}": {"retry": {"failed_at": ${failed}, "retry_at": ${until}, "failures": ${value}}}}}`);
        await fails(/HTTP Error 500/);
      }
    }
    for (const text of ["", "{", "[]", '{"targets": 3}']) {
      fs.writeFileSync(statePath(), text);
      near(await fails(/HTTP Error 500/), 30);
    }
    await isDeferred();
    fs.rmSync(statePath());
    answer = () => [200];
    assert.equal((await run()).code, 0);
    assert.deepEqual(received, ["msg_1", "msg_2"]);
  });
});

// OpenCode 2 keeps the database but writes to session_message / session_v2,
// where it also copied OpenCode 1's messages, with their ids. Made-up data in
// its schema (2.6.7).
describe("OpenCode collector: OpenCode 2", () => {
  const PYTHON = process.platform === "win32" ? "python" : "python3";
  const COLLECTOR = fileURLToPath(new URL("../collectors/opencode.py", import.meta.url));
  const KEY = "ak_v2";
  const V1 = `CREATE TABLE session (id text PRIMARY KEY, parent_id text, title text);
    CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer, time_updated integer, data text);`;
  const V2 = `CREATE TABLE session_v2 (id text PRIMARY KEY, parent_id text, fork_session_id text, title text, time_created integer);
    CREATE TABLE session_message (id text PRIMARY KEY, session_id text, type text, seq integer, time_created integer,
      time_updated integer, data text);
    CREATE TABLE session_part (message_id text, ordinal integer, data text);`;
  const T = START;
  const usage = (input, output, reasoning = 0, read = 0, write = 0) => ({ input, output, reasoning, cache: { read, write } });
  let home, file, db, rec;

  const statePath = () => path.join(home, ".cache", "ai-activity", "opencode.json");
  const session1 = (id, parent = null) => db.prepare("INSERT INTO session VALUES (?, ?, 'secret title')").run(id, parent);
  const session2 = (id, { parent = null, fork = null, created = T } = {}) =>
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, 'secret title', ?)").run(id, parent, fork, created);
  const message1 = (id, session, at, tokens) => db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(id, session, at - 500, at,
    JSON.stringify({ role: "assistant", providerID: "openai", modelID: "gpt-test", time: { created: at - 500, completed: at },
      tokens: { total: tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write, ...tokens } }));
  let seq = 0;
  function message2(id, session, at, tokens, { type = "assistant", model = "gpt-test", completed = true } = {}) {
    const data = { model: { id: model, providerID: "openai", variant: "default" }, time: { created: at - 500 }, content: [], tokens };
    if (type === "assistant" && completed) data.time.completed = at + 20; // a migrated message's differs by some ms
    if (type === "compaction") Object.assign(data, { status: "completed", summary: "secret summary" });
    if (type === "user") Object.assign(data, { text: "secret prompt", model: undefined });
    db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET time_updated = excluded.time_updated, data = excluded.data`)
      .run(id, session, type, seq++, at - 500, at, JSON.stringify(data));
  }
  /** One run, and the entries it sent. */
  const run = (env = {}) => new Promise((resolve, reject) => {
    execFile(PYTHON, [COLLECTOR], { windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home, OPENCODE_DB: file,
      AI_ACTIVITY_URL: rec.base, AI_ACTIVITY_KEY: KEY, ...env } }, (error, _out, stderr) => {
      if (error) return reject(new Error(stderr || error.message));
      assert.equal(stderr, "");
      resolve(rec.take());
    });
  });
  const ids = (sent) => sent.map((m) => m.message_id);

  beforeEach(async () => {
    home = tempHome("ai-activity-opencode-v2-");
    file = path.join(home, "opencode.db");
    db = new Database(file);
    rec = await recordingServer();
  });
  afterEach(async () => {
    db.close();
    await rec.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("a version 2 database alone: answers, subagents as their root, compactions, reasoning apart", async () => {
    db.exec(V2);
    session2("ses_root");
    session2("ses_sub", { parent: "ses_root" });
    message2("msg_user", "ses_root", T + 1, undefined, { type: "user" });
    message2("msg_a", "ses_root", T + 2, usage(10, 20, 30, 40, 50));
    message2("msg_b", "ses_sub", T + 3, usage(1, 2), { model: "gpt-other" });
    message2("msg_compact", "ses_root", T + 4, usage(5, 6, 0, 7), { type: "compaction" });
    message2("msg_failed", "ses_root", T + 5, undefined);
    const sent = await run();
    assert.deepEqual(ids(sent), ["msg_a", "msg_b", "msg_compact"]);
    assert.deepEqual(sent[0], { message_id: "msg_a", session_id: "ses_root", provider_id: "openai", model_id: "gpt-test",
      occurred_at: Math.floor((T + 22) / 1000), utc_offset_min: sent[0].utc_offset_min,
      usage: { input_tokens: 10, output_tokens: 20, reasoning_tokens: 30, cache_read_tokens: 40, cache_write_tokens: 50 } });
    assert.deepEqual([sent[1].session_id, sent[1].model_id], ["ses_root", "gpt-other"]);
    assert.equal(sent[2].occurred_at, Math.floor((T + 4 - 500) / 1000), "a compaction only has its start");
    assert.ok(!JSON.stringify(sent).includes("secret"));
    assert.deepEqual(await run(), [], "nothing new, nothing sent");
  });

  test("an answer being written is sent again with its final counts", async () => {
    db.exec(V2);
    session2("ses_root");
    message2("msg_a", "ses_root", T, undefined, { completed: false });
    assert.deepEqual(await run(), [], "no tokens yet");
    message2("msg_a", "ses_root", T + 10, usage(1, 2), { completed: false });
    assert.deepEqual((await run()).map((m) => m.usage.output_tokens), [2]);
    message2("msg_a", "ses_root", T + 20, usage(1, 9));
    assert.deepEqual((await run()).map((m) => m.usage.output_tokens), [9]);
  });

  test("an upgraded database: migrated messages are sent once, as before, and the ones since go out", async () => {
    db.exec(V1);
    session1("ses_old");
    session1("ses_old_sub", "ses_old");
    message1("msg_old_1", "ses_old", T, usage(1, 2, 3));
    message1("msg_old_2", "ses_old_sub", T + 5000, usage(4, 5));
    const before = await run();
    assert.deepEqual(ids(before), ["msg_old_1", "msg_old_2"]);
    // State as collector version 4 left it: no offset for OpenCode 2's table.
    assert.ok(!Object.keys(targetOffsets(statePath(), rec.base, KEY)).some((k) => k.startsWith("v2 ")));

    db.exec(V2);
    session2("ses_old");
    session2("ses_old_sub", { parent: "ses_old" });
    message2("msg_old_1", "ses_old", T, usage(1, 2, 3));
    message2("msg_old_2", "ses_old_sub", T + 5000, usage(4, 5));
    message2("msg_new", "ses_old", T + 9000, usage(6, 7));
    // Written by version 2 before version 1's last message (both were in use).
    message2("msg_between", "ses_old", T + 2000, usage(8, 9));
    assert.deepEqual(ids(await run()), ["msg_between", "msg_new"]);
    assert.deepEqual(await run(), []);
    // Version 1 still used next to version 2.
    message1("msg_old_3", "ses_old", T + 9500, usage(1, 1));
    message2("msg_new_2", "ses_old", T + 9400, usage(1, 1));
    assert.deepEqual(ids(await run()), ["msg_old_3", "msg_new_2"]);
    // A new server gets everything once, the migrated ones exactly as before.
    const all = await run({ AI_ACTIVITY_KEY: "ak_new" });
    assert.deepEqual(ids(all).sort(), ["msg_between", "msg_new", "msg_new_2", "msg_old_1", "msg_old_2", "msg_old_3"]);
    assert.deepEqual(all.slice(0, 2), before);
  });

  test("a fork's copies of its parent's messages are not counted again", async () => {
    db.exec(V2);
    session2("ses_root");
    message2("msg_a", "ses_root", T, usage(1, 2));
    message2("msg_c", "ses_root", T + 100, usage(3, 4), { type: "compaction" });
    session2("ses_fork", { fork: "ses_root", created: T + 5000 });
    message2("msg_f_0", "ses_fork", T, usage(1, 2));
    message2("msg_f_1", "ses_fork", T + 100, usage(3, 4), { type: "compaction" });
    message2("msg_own", "ses_fork", T + 6000, usage(5, 6));
    const sent = await run();
    assert.deepEqual(ids(sent), ["msg_a", "msg_c", "msg_own"]);
    assert.equal(sent[2].session_id, "ses_fork");
  });

  test("tables of neither version, or version 1's unused session_message, are not an error", async () => {
    assert.deepEqual(await run(), [], "an empty database");
    db.exec(V1);
    db.exec("CREATE TABLE session_message (id text PRIMARY KEY, session_id text, type text)");
    session1("ses_old");
    message1("msg_old", "ses_old", T, usage(1, 2));
    assert.deepEqual(ids(await run()), ["msg_old"]);
  });

  test("a server that stored the migrated messages does not count them again", async () => {
    const srv = await startServer();
    try {
      const env = { AI_ACTIVITY_URL: srv.base, AI_ACTIVITY_KEY: (await newDevice(srv.base, "opencode-v2")).key };
      const total = async () => {
        const t = (await req(srv.base, "GET", "/api/u/admin/summary?tool=opencode", { headers: asNewClient() })).json.total;
        return [t.events, t.tokens, t.sessions];
      };
      db.exec(V1);
      session1("ses_old");
      message1("msg_old", "ses_old", T, usage(100, 20, 10));
      await run(env);
      assert.deepEqual(await total(), [1, 130, 1]);
      // Even once version 1's tables are gone and all of version 2's is sent.
      db.exec(`DROP TABLE message; DROP TABLE session; ${V2}`);
      session2("ses_old");
      message2("msg_old", "ses_old", T, usage(100, 20, 10));
      message2("msg_new", "ses_old", T + 1, usage(1, 2, 5)); // more reasoning than output: added to it
      await run(env);
      assert.deepEqual(await total(), [2, 138, 1]);
    } finally {
      await srv.stop();
    }
  });

  test("the API shows version 1's and version 2's messages as one tool", async () => {
    const srv = await startServer();
    try {
      const env = { AI_ACTIVITY_URL: srv.base, AI_ACTIVITY_KEY: (await newDevice(srv.base, "opencode-both")).key };
      const get = async (route) => (await req(srv.base, "GET", `/api/u/admin/${route}`, { headers: asNewClient() })).json;
      db.exec(V1 + V2);
      session1("ses_v1");
      message1("msg_v1", "ses_v1", T, usage(100, 20, 10));
      session2("ses_v1"); // migrated, then continued in version 2
      message2("msg_v1", "ses_v1", T, usage(100, 20, 10));
      message2("msg_v1_more", "ses_v1", T + 1000, usage(10, 5));
      session2("ses_v2");
      message2("msg_v2", "ses_v2", T + 2000, usage(1000, 200, 0, 30, 4));
      await run(env);
      const tokens = 130 + 15 + 1234;
      for (const query of ["", "?tool=opencode"]) {
        const { total } = await get(`summary${query}`);
        assert.deepEqual([total.events, total.tokens, total.sessions], [3, tokens, 2], `summary${query}`);
        assert.deepEqual(total.by_tool.map((t) => [t.name, t.tokens]), [["opencode", tokens]]);
        assert.deepEqual(total.by_model.map((m) => [m.name, m.tokens]), [["openai/gpt-test", tokens]]);
      }
      const { sessions, total } = await get("sessions?tool=opencode");
      assert.equal(total, 2);
      assert.deepEqual(Object.fromEntries(sessions.map((s) => [s.session_id, [s.tool, s.events]])),
        { ses_v1: ["opencode", 2], ses_v2: ["opencode", 1] });
      // The three messages are seconds apart: one day, or two around midnight.
      const { days } = await get("activity?tool=opencode");
      assert.equal(days.reduce((sum, d) => sum + d.tokens, 0), tokens);
      assert.deepEqual((await get("activity")).days, days, "no other tool has activity");
    } finally {
      await srv.stop();
    }
  });

  test("the plugin has OpenCode 2's shape and collects at start and at the end of each turn", async () => {
    // Installed next to a stub that only notes each run.
    fs.mkdirSync(path.join(home, "plugins"));
    const runs = path.join(home, "runs");
    fs.writeFileSync(path.join(home, "ai-activity-opencode.py"), `open(${JSON.stringify(runs)}, "a").write("x")\n`);
    const file = path.join(home, "plugins", "ai-activity.js");
    fs.writeFileSync(file, PLUGIN);
    const module = await import(pathToFileURL(file).href);
    assert.deepEqual(Object.keys(module), ["default"], "OpenCode 1 refuses exports that are not plugins");
    const plugin = module.default;
    assert.equal(plugin.id, "ai-activity");
    const count = () => (fs.existsSync(runs) ? fs.readFileSync(runs, "utf8").length : 0);
    const reaches = async (n) => {
      assert.ok(await waitFor(() => count() === n), `${count()} runs, expected ${n}`);
      assert.ok(await processesGone(home));
      assert.equal(count(), n);
    };
    let push, options;
    const ctx = { event: { subscribe(o) {
      options = o;
      return (async function* () {
        while (!o.signal.aborted) yield await new Promise((resolve) => { push = resolve; });
      })();
    } } };
    const cleanup = plugin.setup(ctx);
    assert.equal(typeof cleanup, "function");
    await reaches(1);
    let n = 1;
    for (const type of options.types) {
      push({ type, data: { sessionID: "ses_root" } });
      await reaches(++n);
    }
    assert.deepEqual(options.types.map((t) => t.split(".").at(-1)), ["succeeded", "failed", "interrupted"]);
    push({ type: "session.step.ended", data: {} });
    await reaches(n);
    cleanup();
    assert.ok(options.signal.aborted);
    // A stream that fails never reaches OpenCode.
    plugin.setup({ event: { subscribe() { throw new Error("no events"); } } });
    await reaches(n + 1);
  });
});
