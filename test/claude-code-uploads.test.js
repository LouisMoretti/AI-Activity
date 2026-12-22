// How the Claude Code collector's token run (--worker, in the foreground)
// behaves when uploads fail: back-off, kept progress, what is sent again.
// A scripted fake server; fake transcripts in a temporary HOME.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { PYTHON, tempHome, targetOffsets, collectorTarget } from "./helpers.js";

const SCRIPT = fileURLToPath(new URL("../collectors/claude-code.py", import.meta.url));
const KEY = "ak_uploads";

const entry = (id, output, session = "s", extra = {}) => JSON.stringify({
  type: "assistant", sessionId: session, timestamp: "2026-09-20T10:00:00.000Z",
  message: { id, model: "claude-test", content: [{ type: "text", text: "secret é reply" }], usage: { input_tokens: 1, output_tokens: output } },
  ...extra,
}) + "\n";
const ids = (messages) => messages.map((m) => m.message_id);

describe("Claude Code collector: failed and interrupted uploads", () => {
  let home, project, server, base, received, answer;
  const cache = (name) => path.join(home, ".cache", "ai-activity", name);
  const write = (name, text) => {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const offsets = (url = base) => targetOffsets(cache("offsets.json"), url, KEY);
  /** One token run; the messages of each request it made. */
  const run = (url = base, args = [SCRIPT, "--worker"]) => new Promise((resolve) => {
    received = [];
    const env = { ...process.env, HOME: home, USERPROFILE: home, AI_ACTIVITY_URL: url, AI_ACTIVITY_KEY: KEY };
    execFile(PYTHON, args, { env, windowsHide: true }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stderr, batches: received.map((b) => b.messages), bodies: received }));
  });
  const retry = (url = base) => {
    try {
      return JSON.parse(fs.readFileSync(cache("claude-code-retry.json"), "utf8")).targets[collectorTarget(url, KEY)];
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
  };
  /** Rewrites this target's back-off, e.g. as if it had been saved earlier. */
  const setRetry = (change) => {
    const saved = JSON.parse(fs.readFileSync(cache("claude-code-retry.json"), "utf8"));
    Object.assign(saved.targets[collectorTarget(base, KEY)], change(retry()));
    fs.writeFileSync(cache("claude-code-retry.json"), JSON.stringify(saved));
  };
  /** As if the wait were over. */
  const elapse = () => setRetry((r) => ({ at: r.at - r.delay - 1 }));

  beforeEach(async () => {
    home = tempHome("ai-activity-uploads-");
    project = path.join(home, ".claude", "projects", "-work");
    fs.mkdirSync(project, { recursive: true });
    received = [];
    answer = () => [200];
    server = http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      received.push(JSON.parse(body));
      const [status, headers = {}] = answer(received.length);
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify({ ok: status === 200 }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  for (const status of [429, 503, 500, 401, 426]) {
    test(`HTTP ${status} holds the next run back, which says so; then everything goes out`, async () => {
      write("s.jsonl", entry("msg_a", 1));
      answer = () => [status];
      assert.equal((await run()).code, 1);
      assert.equal(received.length, 1);
      assert.equal(retry().delay, 30);
      answer = () => [200];
      const held = await run();
      assert.equal(held.code, 1, "a run by hand does not pass for a success");
      assert.match(held.stderr, /next one in \d+ s/);
      assert.equal(received.length, 0);
      elapse();
      const back = await run();
      assert.equal(back.code, 0, back.stderr);
      assert.deepEqual(back.batches.map(ids), [["msg_a"]]);
      assert.equal(retry(), undefined, "a success clears it");
    });
  }

  test("a held back run does not read the transcripts", async () => {
    const file = write("s.jsonl", entry("msg_a", 1));
    answer = () => [500];
    await run();
    // Reading a directory named like a transcript fails: the run would say so.
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.match((await run()).stderr, /next one in/);
    elapse();
    assert.doesNotMatch((await run()).stderr, /next one in/);
  });

  test("the wait doubles up to 15 minutes, and starts over after a success", async () => {
    write("s.jsonl", entry("msg_a", 1));
    answer = () => [500];
    const delays = [];
    for (let i = 0; i < 7; i++) {
      await run();
      assert.equal(received.length, 1);
      delays.push(retry().delay);
      elapse();
    }
    assert.deepEqual(delays, [30, 60, 120, 240, 480, 900, 900]);
    answer = () => [200];
    assert.equal((await run()).code, 0);
    fs.appendFileSync(path.join(project, "s.jsonl"), entry("msg_b", 1));
    answer = () => [500];
    await run();
    assert.equal(retry().delay, 30);
  });

  test("Retry-After counts when it is valid and longer", async () => {
    write("s.jsonl", entry("msg_a", 1));
    const delayFor = async (value) => {
      fs.rmSync(cache("claude-code-retry.json"), { force: true });
      answer = () => [429, { "retry-after": value }];
      await run();
      return retry().delay;
    };
    assert.equal(await delayFor("1200"), 1200);
    assert.equal(await delayFor("5"), 30);
    assert.equal(await delayFor("soon"), 30);
    assert.equal(await delayFor("-5"), 30);
    assert.equal(await delayFor("99999999999"), 86400);
    const dated = await delayFor(new Date(Date.now() + 600_000).toUTCString());
    assert.ok(dated > 500 && dated <= 600, String(dated));
    assert.equal(await delayFor(new Date(Date.now() - 600_000).toUTCString()), 30);
  });

  test("an unreachable server backs off too, for its own target only", async () => {
    write("s.jsonl", entry("msg_a", 1));
    const down = "http://127.0.0.1:9";
    assert.equal((await run(down)).code, 1);
    assert.equal(retry(down).delay, 30);
    assert.match((await run(down)).stderr, /next one in/);
    const other = await run();
    assert.equal(other.code, 0, other.stderr);
    assert.deepEqual(other.batches.map(ids), [["msg_a"]]);
    assert.equal(retry(down).delay, 30, "another server's success leaves it alone");
    const text = fs.readFileSync(cache("claude-code-retry.json"), "utf8");
    assert.ok(!text.includes(KEY) && !text.includes("127.0.0.1"), text);
  });

  test("a broken back-off file or a clock moved back holds nothing back", async () => {
    write("s.jsonl", entry("msg_a", 1));
    answer = () => [500];
    await run();
    const saved = fs.readFileSync(cache("claude-code-retry.json"));
    const now = Date.now() / 1000;
    const fp = collectorTarget(base, KEY);
    for (const [what, content] of [
      ["the clock moved back", JSON.stringify({ targets: { [fp]: { failures: 3, at: now + 3600, delay: 120 } } })],
      ["an endless delay", JSON.stringify({ targets: { [fp]: { failures: 3, at: now - 1, delay: 1e12 } } })],
      ["not numbers", JSON.stringify({ targets: { [fp]: { failures: "x", at: "now", delay: true } } })],
      ["infinity", `{"targets": {"${fp}": {"failures": -1, "at": -1e999, "delay": 1e999}}}`],
      ["a list", JSON.stringify({ targets: [] })],
      ["cut short", saved.subarray(0, 40)],
      ["not text", Buffer.from([0xff, 0xfe, 0x00, 0x80])],
      ["empty", ""],
    ]) {
      fs.writeFileSync(cache("claude-code-retry.json"), content);
      await run();
      assert.equal(received.length, 1, what);
      assert.ok(retry().delay <= 900, what);
    }
  });

  test("deleting offsets.json (a replay) is not held back", async () => {
    write("s.jsonl", entry("msg_a", 1));
    assert.equal((await run()).code, 0);
    fs.appendFileSync(path.join(project, "s.jsonl"), entry("msg_b", 1));
    answer = () => [500];
    await run();
    await run();
    assert.equal(received.length, 0, "held back");
    fs.rmSync(cache("offsets.json"));
    answer = () => [200];
    assert.deepEqual((await run()).batches.map(ids), [["msg_a", "msg_b"]]);
  });

  test("the status line neither waits for a held back token run nor starts one", async () => {
    write("s.jsonl", entry("msg_a", 1));
    answer = () => [500];
    await run();
    const before = retry();
    answer = () => [200];
    received = [];
    await new Promise((resolve) => {
      const env = { ...process.env, HOME: home, USERPROFILE: home, AI_ACTIVITY_URL: base, AI_ACTIVITY_KEY: KEY };
      const p = execFile(PYTHON, [SCRIPT, "--worker", "--status"], { env, windowsHide: true }, resolve);
      p.stdin.end(JSON.stringify({ session_id: "s", rate_limits: { five_hour: { used_percentage: 5, resets_at: 1999999999 } } }));
    });
    assert.equal(received.length, 1);
    assert.equal(received[0].rate_limits.five_hour.used_percentage, 5);
    assert.deepEqual(retry(), before);
  });
});
