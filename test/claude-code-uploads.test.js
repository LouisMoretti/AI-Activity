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

  test("a run cut short keeps its accepted batches: the next one resumes after them", async () => {
    // Three files, read in no particular order: 1,300 messages in batches of 400.
    const sizes = [600, 450, 250];
    const files = sizes.map((n, f) =>
      write(`${f}.jsonl`, Array.from({ length: n }, (_, i) => entry(`msg_${f}_${i}`, 5, `s${f}`)).join("")));
    const everything = sizes.flatMap((n, f) => Array.from({ length: n }, (_, i) => `msg_${f}_${i}`));
    answer = (n) => [n <= 2 ? 200 : 500];
    const first = await run();
    assert.equal(first.code, 1);
    assert.deepEqual(first.batches.map((b) => b.length), [400, 400, 400]);
    const accepted = new Set(ids(first.batches.slice(0, 2).flat()));
    elapse();
    answer = () => [200];
    const second = await run();
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(ids(second.batches.flat()).sort(), everything.filter((id) => !accepted.has(id)).sort(),
      "exactly what was not accepted, even inside one file");
    for (const f of files) assert.equal(offsets()[f], fs.statSync(f).size);
    assert.equal((await run()).batches.length, 0);
  });

  test("a killed run keeps its accepted batches", async () => {
    write("a.jsonl", Array.from({ length: 900 }, (_, i) => entry(`msg_${i}`, 5)).join(""));
    let child;
    answer = (n) => {
      if (n === 2) child.kill("SIGKILL"); // the second batch arrives, its answer does not
      return [200];
    };
    received = [];
    await new Promise((resolve) => {
      const env = { ...process.env, HOME: home, USERPROFILE: home, AI_ACTIVITY_URL: base, AI_ACTIVITY_KEY: KEY };
      child = execFile(PYTHON, [SCRIPT, "--worker"], { env, windowsHide: true }, resolve);
    });
    assert.equal(received.length, 2);
    const next = await run();
    assert.deepEqual(next.batches.map((b) => b.length), [400, 100]);
    assert.equal(next.batches[0][0].message_id, "msg_400");
  });

  test("the best entry of a message id spread across files wins, also around a cut", async () => {
    // Every id is partial in one file and final in another; both files are longer than a batch.
    const n = 500;
    write("one.jsonl", Array.from({ length: n }, (_, i) => entry(`msg_${i}`, i % 2 ? 1 : 100, "one")).join(""));
    write("two.jsonl", Array.from({ length: n }, (_, i) => entry(`msg_${n - 1 - i}`, (n - 1 - i) % 2 ? 100 : 1, "two")).join(""));
    answer = (k) => [k === 1 ? 200 : 503];
    const first = await run();
    assert.deepEqual(first.batches.map((b) => b.length), [400, 100]);
    for (const m of first.batches.flat()) assert.equal(m.usage.output_tokens, 100, m.message_id);
    elapse();
    answer = () => [200];
    const second = await run();
    assert.equal(second.code, 0, second.stderr);
    // As the server does: more output tokens replace, anything else is a replay.
    const stored = new Map();
    for (const m of [...first.batches[0], ...second.batches.flat()]) {
      if (m.usage.output_tokens > (stored.get(m.message_id)?.usage.output_tokens ?? -1)) stored.set(m.message_id, m);
    }
    assert.equal(stored.size, n);
    for (const m of stored.values()) assert.equal(m.usage.output_tokens, 100, m.message_id);
    assert.equal((await run()).batches.length, 0);
  });

  test("at equal counts the session's own file wins over a subagent's, whatever the order", async () => {
    const both = ["msg_1", "msg_2"].map((id) => entry(id, 7, "main", { requestId: "r" })).join("");
    write("main/subagents/agent-x.jsonl", both.replaceAll("claude-test", "from-agent"));
    write("main.jsonl", both);
    write("zz/subagents/agent-y.jsonl", both.replaceAll("claude-test", "from-agent"));
    assert.deepEqual((await run()).batches.flat().map((m) => [m.message_id, m.model]).sort(),
      [["msg_1", "claude-test"], ["msg_2", "claude-test"]]);
  });

  test("a partial last line is read again once complete, a partial message replaced by its final one", async () => {
    const whole = entry("msg_a", 1);
    const late = entry("msg_é", 9);
    const cut = Buffer.from(late).indexOf(Buffer.from("é")) + 1; // inside a character
    const file = write("s.jsonl", Buffer.concat([Buffer.from(whole), Buffer.from(late).subarray(0, cut)]));
    assert.deepEqual((await run()).batches.map(ids), [["msg_a"]]);
    assert.equal(offsets()[file], Buffer.byteLength(whole));
    assert.equal((await run()).batches.length, 0, "still being written");
    fs.appendFileSync(file, Buffer.concat([Buffer.from(late).subarray(cut), Buffer.from(entry("msg_a", 50))]));
    const [batch] = (await run()).batches;
    assert.deepEqual(batch.map((m) => [m.message_id, m.usage.output_tokens]), [["msg_é", 9], ["msg_a", 50]]);
    assert.equal(offsets()[file], fs.statSync(file).size);
  });

  test("a session's context follows its last batch; without it, that batch is not over", async () => {
    write("s.jsonl", Array.from({ length: 500 }, (_, i) => entry(`msg_${i}`, 5)).join(""));
    fs.mkdirSync(path.dirname(cache("x")), { recursive: true });
    const context = { session_id: "s", used_pct: 37, window_size: 200000 };
    fs.writeFileSync(cache("status.json"), JSON.stringify({
      targets: { [collectorTarget(base, KEY)]: { contexts: { s: { context, occurred_at: 1790000000 } } } },
    }));
    answer = (n) => [n <= 2 ? 200 : 503];
    const first = await run();
    assert.deepEqual(first.bodies.map((b) => b.messages?.length ?? b.context), [400, 100, context]);
    elapse();
    answer = () => [200];
    assert.deepEqual((await run()).bodies.map((b) => b.messages?.length ?? b.context), [100, context]);
  });

  test("a transcript is read in the memory of its longest line, not of the whole file", async () => {
    // 24 MB: 200 messages among 3,000 other lines of 8 KB.
    const other = JSON.stringify({ type: "user", message: { content: "x".repeat(8000) } }) + "\n";
    const file = write("s.jsonl", Array.from({ length: 200 }, (_, i) => entry(`msg_${i}`, 5) + other.repeat(15)).join(""));
    const { stderr, stdout } = await new Promise((resolve) => execFile(PYTHON, ["-c", `
import importlib.util, sys, tracemalloc
spec = importlib.util.spec_from_file_location("collector", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
best, marks = {}, []
tracemalloc.start()
m.read(sys.argv[2], 0, best, marks)
print(len(best), marks[-1][2], tracemalloc.get_traced_memory()[1])
`, SCRIPT, file], { windowsHide: true }, (_, stdout, stderr) => resolve({ stdout, stderr })));
    const [count, end, peak] = stdout.trim().split(" ").map(Number);
    assert.equal(count, 200, stderr);
    assert.equal(end, fs.statSync(file).size);
    assert.ok(peak < 2e6, `${peak} bytes at the peak for a ${end}-byte file`);
  });

  test("unchanged offsets are not written again, a target used again is", async () => {
    write("s.jsonl", entry("msg_a", 1));
    write("partial.jsonl", entry("msg_b", 1) + entry("msg_c", 1).trimEnd());
    write("empty.jsonl", "");
    assert.equal((await run()).code, 0);
    // The same content written another way: any write would show.
    const pretty = () => {
      const text = JSON.stringify(JSON.parse(fs.readFileSync(cache("offsets.json"), "utf8")), null, 2);
      fs.writeFileSync(cache("offsets.json"), text);
      return text;
    };
    const text = pretty();
    assert.deepEqual((await run()).batches, []);
    assert.equal(fs.readFileSync(cache("offsets.json"), "utf8"), text);
    // Kept targets are the most recently used ones, sent to or not.
    await run(base + "/other");
    pretty();
    await run();
    const targets = Object.keys(JSON.parse(fs.readFileSync(cache("offsets.json"), "utf8")).targets);
    assert.deepEqual(targets, [collectorTarget(base + "/other", KEY), collectorTarget(base, KEY)]);
  });
});
