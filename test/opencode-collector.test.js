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
    hooks = await (await import(pathToFileURL(plugin).href)).AIActivity({});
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
