// Cursor collector overhead benchmark (issue #243, part of #194).
//
//   node scripts/bench/cursor.ts                  # everything, about 10-20 minutes
//   node scripts/bench/cursor.ts --quick          # sizes 200,2000, 3 runs: a smoke run
//   node scripts/bench/cursor.ts --only hooks,uploader --sizes 1000,10000 --runs 5
//   node scripts/bench/cursor.ts --only burst --sizes 10000 --bursts 100,200   # more simultaneous hooks
//   node scripts/bench/cursor.ts --out bench-cursor.md
//   node scripts/bench/cursor.ts --script /path/to/other/cursor.py   # compare another copy
//
// Runs collectors/cursor.py in throwaway HOME directories under a temp
// directory (never the real home), against a throwaway real server (the
// test harness's, on a temp database) through a counting proxy, and prints
// Markdown tables. Linux only: CPU time, peak memory and I/O come from the
// process itself (see SITE below), which needs /proc and `resource`.
//
// Scenarios (--only, comma separated; default all):
//   floor     an empty Python interpreter, the floor of every other number
//   hooks     `--hook` latency vs journal size, and the detached worker it starts
//   uploader  first import, `--replay`, steady state (nothing new) per size, journal size
//   e2e       the same history to the real server: rate limits, runs needed, totals match
//   faults    slow / refusing / unreachable / hung server: retries, locks, process counts
//   burst     simultaneous hooks, and hooks while a large upload is running
//
// Every figure is taken from the process itself, not the wall clock alone:
// other programs on a shared machine make wall time noisy, CPU time (user +
// system), peak RSS (ru_maxrss) and bytes (/proc/self/io) much less so. Each
// measurement repeats --runs times (default 5); tables give the median and
// the maximum. Wall time is the Node side's: spawn to exit.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let SCRIPT = path.join(ROOT, "collectors", "cursor.py");
const PYTHON = process.env.PYTHON || "python3";

interface Options {
  help: boolean;
  quick: boolean;
  sizes: number[];
  runs: number;
  hooks: number;
  bursts: number[];
  only: string[];
  out: string | null;
  dir: string;
  script: string | null;
}

function parseArgs(argv: string[]): Options {
  const o: Options = { help: false, quick: false, sizes: [1000, 10000, 100000], runs: 5, hooks: 30, bursts: [5, 20, 50],
    only: [], out: null, dir: os.tmpdir(), script: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") { o.help = true; continue; }
    if (flag === "--quick") { o.quick = true; continue; }
    if (!["--sizes", "--runs", "--hooks", "--bursts", "--only", "--out", "--dir", "--script"].includes(flag)) throw new Error(`unknown argument ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--sizes") o.sizes = value.split(",").map(Number);
    else if (flag === "--runs") o.runs = Number(value);
    else if (flag === "--hooks") o.hooks = Number(value);
    else if (flag === "--bursts") o.bursts = value.split(",").map(Number);
    else if (flag === "--only") o.only = value.split(",");
    else if (flag === "--out") o.out = value;
    else if (flag === "--script") o.script = path.resolve(value);
    else o.dir = value;
  }
  if (o.quick) { o.sizes = [200, 2000]; o.runs = Math.min(o.runs, 3); o.hooks = 8; }
  if (o.sizes.some((n) => !Number.isInteger(n) || n < 1) || !(o.runs >= 1) || !(o.hooks >= 1)) throw new Error("bad --sizes, --runs or --hooks");
  return o;
}

// --- measuring inside the Python processes -------------------------------

// Loaded into every Python process of the benchmark through PYTHONPATH (it is
// the standard `sitecustomize` hook). At exit each process appends one JSON
// line: CPU time, peak RSS, /proc/self/io counters and its own wall time since
// it was started. This covers the hook and the detached worker it starts,
// which the Node side cannot wait for. Inactive without AI_ACTIVITY_BENCH_LOG.
const SITE = `
import atexit, json, os, resource, sys, time
_log = os.environ.get("AI_ACTIVITY_BENCH_LOG")
if _log:
    def _done():
        r = resource.getrusage(resource.RUSAGE_SELF)
        io = {}
        try:
            with open("/proc/self/io") as f:
                for line in f:
                    k, v = line.split(":")
                    io[k.strip()] = int(v)
            with open("/proc/self/stat") as f:
                started = int(f.read().rsplit(")", 1)[1].split()[19]) / os.sysconf("SC_CLK_TCK")
            wall = time.clock_gettime(time.CLOCK_BOOTTIME) - started
        except OSError:
            wall = None
        rec = {"pid": os.getpid(), "argv": sys.argv[1:], "user": r.ru_utime, "sys": r.ru_stime,
               "rss_kb": r.ru_maxrss, "wall": wall, "io": io, "at": time.time()}
        with open(_log, "a") as out:
            out.write(json.dumps(rec) + "\\n")
    atexit.register(_done)
`;

// Builds a journal of n turns with the collector's own schema and code
// (journal(), metric_event(), store_event()): one transaction, like n hooks'
// worth of rows. Prints the expected server-side totals.
const SEED = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location("cursor", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
n = int(sys.argv[2]); now = int(time.time())
models = ["composer-2.5", "claude-sonnet-5", "gpt-6", "auto"]
tokens = 0
with m.journal() as db:
    db.execute("BEGIN IMMEDIATE")
    with db:
        for i in range(n):
            inp = 1500 + (i * 7919) % 90000
            out = 40 + (i * 104729) % 4000
            cw = inp // 20 if i % 5 == 0 else 0
            cr = min(inp - cw, inp * (i % 7) // 10)
            ev = m.metric_event({"conversation_id": "s%d-c%d" % (n, i // 20), "generation_id": "s%d-g%d" % (n, i),
                                 "model_id": models[i % 4], "timestamp": now - (n - i) * 300,
                                 "input_tokens": inp, "output_tokens": out,
                                 "cache_read_tokens": cr, "cache_write_tokens": cw}, live=False)
            m.store_event(db, ev)
            tokens += inp + out
print(json.dumps({"count": n, "tokens": tokens, "conversations": (n + 19) // 20}))
`;

interface Rec {
  pid: number; argv: string[]; user: number; sys: number; rss_kb: number; wall: number | null;
  io: Record<string, number>; at: number;
}
interface Run {
  code: number | null; wall: number; stdout: string; stderr: string; rec?: Rec; cpu: number; rssMb: number;
  readKb: number; writeKb: number; // bytes the process asked to read / write (rchar / wchar), minus none
  procRead: number; procWrite: number; // storage-layer bytes (read_bytes / write_bytes)
}

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, min: s[0], med: s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2,
    p95: q(0.95), max: s[s.length - 1], sum: s.reduce((a, b) => a + b, 0) };
};
const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : "-");
const medMax = (xs: number[], d = 1) => (xs.length ? `${f(stats(xs).med, d)} / ${f(stats(xs).max, d)}` : "-");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function table(headers: string[], rows: string[][]): string {
  return [`| ${headers.join(" | ")} |`, `|${headers.map(() => " --- ").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

// --- counting proxy in front of the real server --------------------------

type Mode =
  | { kind: "stub" } // accepts every batch at once (isolates the collector from the server)
  | { kind: "real"; base: string } // forwards to the throwaway real server
  | { kind: "status"; status: number; retryAfter?: string } // refuses
  | { kind: "delay"; ms: number } // accepts after a delay
  | { kind: "hang" }; // never answers

class Proxy {
  mode: Mode = { kind: "stub" };
  requests = 0; bytesIn = 0; bytesOut = 0; messages = 0; inflight = 0; maxInflight = 0;
  statuses: Record<string, number> = {};
  ids = new Set<string>();
  stamps: number[] = [];
  private sockets = new Set<net.Socket>();
  server: http.Server;
  url = "";
  constructor() {
    this.server = http.createServer(async (q, res) => {
      const chunks: Buffer[] = [];
      for await (const c of q) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      this.requests++; this.bytesIn += body.length; this.stamps.push(Date.now());
      this.inflight++; this.maxInflight = Math.max(this.maxInflight, this.inflight);
      const done = (status: number, text: string, headers: Record<string, string> = {}) => {
        this.inflight--;
        this.statuses[status] = (this.statuses[status] ?? 0) + 1;
        this.bytesOut += text.length;
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(text);
      };
      const m = this.mode;
      if (m.kind === "hang") { res.on("close", () => { this.inflight--; }); return; }
      if (m.kind === "status") return done(m.status, '{"error":"refused"}', m.retryAfter ? { "retry-after": m.retryAfter } : {});
      if (m.kind === "real") {
        const answer = await fetch(m.base + q.url, { method: q.method, body, headers: {
          authorization: String(q.headers.authorization ?? ""), "content-type": String(q.headers["content-type"] ?? "") } });
        const text = await answer.text();
        const retry = answer.headers.get("retry-after");
        if (answer.status === 200) this.count(body);
        return done(answer.status, text, retry ? { "retry-after": retry } : {});
      }
      if (m.kind === "delay") await sleep(m.ms);
      const n = this.count(body);
      done(200, JSON.stringify({ ok: true, messages: n }));
    });
    this.server.on("connection", (s) => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
  }
  private count(body: Buffer): number {
    let n = 0;
    try {
      const messages = JSON.parse(body.toString()).messages ?? [];
      for (const x of messages) { n++; this.ids.add(`${x.conversation_id}:${x.generation_id}`); }
    } catch { /* not JSON */ }
    this.messages += n;
    return n;
  }
  async listen() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}`;
  }
  reset(mode: Mode = { kind: "stub" }) {
    this.mode = mode;
    this.requests = this.bytesIn = this.bytesOut = this.messages = this.maxInflight = 0;
    this.statuses = {}; this.ids = new Set(); this.stamps = [];
  }
  dropHung() { for (const s of this.sockets) s.destroy(); this.inflight = 0; }
  close() { this.dropHung(); this.server.close(); }
}

// --- homes, processes ----------------------------------------------------

class Home {
  dir: string; home: string; script: string; log: string; cache: string; db: string; seen = 0;
  constructor(dir: string) {
    this.dir = dir;
    this.home = path.join(dir, "home");
    this.cache = path.join(this.home, ".cache", "ai-activity");
    this.db = path.join(this.cache, "cursor.db");
    // Where the installer puts it (README.md), so its command line is unique to this home.
    this.script = path.join(this.home, ".cursor", "hooks", "ai-activity-cursor.py");
    this.log = path.join(dir, "metrics.jsonl");
    fs.mkdirSync(path.dirname(this.script), { recursive: true });
    fs.copyFileSync(SCRIPT, this.script);
    fs.writeFileSync(this.log, "");
  }
  env(url: string, key: string): NodeJS.ProcessEnv {
    return { ...process.env, HOME: this.home, USERPROFILE: this.home, AI_ACTIVITY_URL: url, AI_ACTIVITY_KEY: key,
      PYTHONPATH: path.join(path.dirname(this.dir), "site"), AI_ACTIVITY_BENCH_LOG: this.log };
  }
  records(): Rec[] {
    return fs.readFileSync(this.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  /** Records written since the last call. */
  fresh(): Rec[] { const all = this.records(); const out = all.slice(this.seen); this.seen = all.length; return out; }
  /** Processes whose command line mentions this home's script. */
  procs(): number[] {
    const out: number[] = [];
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
      try {
        if (fs.readFileSync(`/proc/${name}/cmdline`, "utf8").includes(this.script)) out.push(Number(name));
      } catch { /* gone */ }
    }
    return out;
  }
  async idle(ms = 120000): Promise<boolean> {
    const end = Date.now() + ms;
    let quiet = 0;
    while (Date.now() < end) {
      if (this.procs().length === 0) { if (++quiet >= 3) return true; } else quiet = 0;
      await sleep(25);
    }
    return false;
  }
  rm() { fs.rmSync(this.dir, { recursive: true, force: true }); }
}

function measure(run: { code: number | null; wall: number; stdout: string; stderr: string }, rec?: Rec): Run {
  const io = rec?.io ?? {};
  return { ...run, rec, cpu: rec ? (rec.user + rec.sys) * 1000 : NaN, rssMb: rec ? rec.rss_kb / 1024 : NaN,
    readKb: (io.rchar ?? NaN) / 1024, writeKb: (io.wchar ?? NaN) / 1024,
    procRead: (io.read_bytes ?? NaN) / 1024, procWrite: (io.write_bytes ?? NaN) / 1024 };
}

/** Runs one collector process to its end; wall time is spawn to exit. */
function run(h: Home, args: string[], env: NodeJS.ProcessEnv, stdin = "", python = [h.script]): Promise<Run> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(PYTHON, [...python, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
    child.on("exit", (code) => {
      const wall = performance.now() - t0;
      // The record is written by the process before it exits.
      const rec = h.records().findLast((r) => r.pid === child.pid);
      resolve(measure({ code, wall, stdout, stderr }, rec));
    });
  });
}

let nonce = 0;
/** A realistic afterAgentResponse input: Cursor sends the reply and prompt text too (never stored). */
function hookPayload(over: Record<string, unknown> = {}): string {
  const k = ++nonce;
  return JSON.stringify({ hook_event_name: "afterAgentResponse", conversation_id: `bench-c${k % 50}`,
    generation_id: `bench-g${Date.now().toString(36)}-${k}`, model: "composer-2.5",
    input_tokens: 21000 + k, output_tokens: 900, cache_read_tokens: 18000, cache_write_tokens: 1000,
    text: "x".repeat(12000), prompt: "y".repeat(4000), workspace_roots: ["/home/bench/project"],
    transcript_path: "/home/bench/.cursor/transcript.jsonl", user_email: "bench@example.invalid", ...over });
}

let templateRoot = "";
const templates = new Map<number, { path: string; expected: { count: number; tokens: number; conversations: number } }>();
function template(n: number) {
  let t = templates.get(n);
  if (t) return t;
  const h = new Home(fs.mkdtempSync(path.join(templateRoot, `seed-${n}-`)));
  const out = execFileSync(PYTHON, ["-c", SEED, h.script, String(n)], { env: { ...process.env, HOME: h.home, USERPROFILE: h.home }, encoding: "utf8" });
  t = { path: path.join(templateRoot, `cursor-${n}.db`), expected: JSON.parse(out) };
  fs.copyFileSync(h.db, t.path); // the seeding process was the last connection: WAL checkpointed and removed
  h.rm();
  templates.set(n, t);
  return t;
}

let scratch = "";
let homeSeq = 0;
function newHome(size = 0): Home {
  const h = new Home(path.join(scratch, `h${++homeSeq}`, "x"));
  if (size) {
    fs.mkdirSync(h.cache, { recursive: true, mode: 0o700 });
    fs.copyFileSync(template(size).path, h.db);
    fs.chmodSync(h.db, 0o600);
  }
  return h;
}

const dbInfo = (h: Home) => {
  const stat = (p: string) => (fs.existsSync(p) ? fs.statSync(p).size : 0);
  return { db: stat(h.db), wal: stat(h.db + "-wal") };
};
const targets = (h: Home) => {
  const db = new Database(h.db, { readonly: true });
  try { return db.prepare("SELECT revision, retry_at FROM targets").all() as { revision: number; retry_at: number }[]; } finally { db.close(); }
};
const maxRevision = (h: Home) => {
  const db = new Database(h.db, { readonly: true });
  try { return (db.prepare("SELECT value FROM metadata WHERE key = 'revision'").get() as { value: number }).value; } finally { db.close(); }
};
const eventCount = (h: Home) => {
  if (!fs.existsSync(h.db)) return 0;
  const db = new Database(h.db, { readonly: true });
  try { return (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n; } finally { db.close(); }
};

// --- scenarios -----------------------------------------------------------

type Ctx = { opts: Options; proxy: Proxy; realBase: string; makeKey: () => Promise<string>; serverTotals: () => Promise<{ tokens: number; sessions: number }> };
const out: string[] = [];
const say = (s = "") => { out.push(s); console.log(s); };

const runCols = ["wall ms", "CPU ms", "RSS MiB"];
const runCells = (rs: Run[]) => [medMax(rs.map((r) => r.wall)), medMax(rs.map((r) => r.cpu)), medMax(rs.map((r) => r.rssMb))];

async function floor(c: Ctx) {
  say("### Interpreter floor\n");
  say("`python3 -c pass` with the same measuring hook, and `import cursor` alone (what every hook and worker pays before it does anything). Both include about 7 ms of CPU for the measuring hook itself (plain `python3 -c pass` is about 33 ms here).\n");
  const h = newHome();
  const env = h.env(c.proxy.url, "ak_bench");
  const empty: Run[] = [], imports: Run[] = [];
  for (let i = 0; i < c.opts.runs; i++) {
    empty.push(await run(h, [], env, "", ["-c", "pass"]));
    // `import cursor` is what every hook and worker pays before doing anything.
    imports.push(await run(h, [], env, "", ["-c", `import importlib.util,sys\nspec=importlib.util.spec_from_file_location("cursor",${JSON.stringify(h.script)})\nm=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)`]));
  }
  say(table(["process", ...runCols, "read KiB (rchar)"], [
    ["python3 -c pass", ...runCells(empty), medMax(empty.map((r) => r.readKb), 0)],
    ["import cursor.py (module only)", ...runCells(imports), medMax(imports.map((r) => r.readKb), 0)],
  ]));
  say("\nCells are median / max over " + c.opts.runs + " runs.\n");
  h.rm();
}

async function hooks(c: Ctx) {
  say("### Hook latency and the worker it starts, by journal size\n");
  say(`Sequential \`--hook\` runs (${c.opts.hooks} per size), each with a realistic ~16 KiB input (reply and prompt text, never stored) and a new generation id, waiting for the detached worker to finish between hooks. The server is the accept-all stub, so only the collector is measured. "worker" is the detached uploader that one hook starts: it posts that one turn. Cells are median / max.\n`);
  const rows: string[][] = [], workerRows: string[][] = [];
  for (const size of [0, ...c.opts.sizes]) {
    const h = newHome(size);
    const env = h.env(c.proxy.url, "ak_bench");
    c.proxy.reset();
    // Bring the target up to date first (one steady-state run), so the worker uploads only the hook's turn.
    if (size) { await run(h, [], env); await h.idle(); }
    h.fresh(); c.proxy.reset();
    const hookRuns: Run[] = [], workers: Rec[] = [];
    for (let i = 0; i < c.opts.hooks; i++) {
      hookRuns.push(await run(h, ["--hook"], env, hookPayload()));
      if (!(await h.idle())) throw new Error("worker did not finish");
      workers.push(...h.fresh().filter((r) => !r.argv.includes("--hook")));
    }
    const bad = hookRuns.filter((r) => r.code !== 0 || r.stdout.trim() !== "{}" || r.stderr).length;
    const hz = hookRuns.slice(1); // the first hook after the seed also fills caches; reported separately below
    rows.push([String(size), String(eventCount(h)), medMax(hz.map((r) => r.wall)), f(stats(hookRuns.map((r) => r.wall)).p95),
      medMax(hz.map((r) => r.cpu)), medMax(hz.map((r) => r.rssMb)), medMax(hz.map((r) => r.writeKb)), medMax(hz.map((r) => r.procWrite), 0), String(bad)]);
    workerRows.push([String(size), String(workers.length), medMax(workers.map((r) => (r.user + r.sys) * 1000)),
      medMax(workers.map((r) => (r.wall ?? NaN) * 1000)), medMax(workers.map((r) => r.rss_kb / 1024)),
      medMax(workers.map((r) => (r.io.write_bytes ?? 0) / 1024), 0), String(c.proxy.requests), String(c.proxy.messages)]);
    h.rm();
  }
  say("Hook (the process Cursor waits for; limit 5 s):\n");
  say(table(["journal turns", "turns after", "wall ms", "p95 wall", "CPU ms", "RSS MiB", "wchar KiB", "write_bytes KiB", "bad exits"], rows));
  say("\nWorker started by each hook (detached, not waited for):\n");
  say(table(["journal turns", "workers", "CPU ms", "wall ms", "RSS MiB", "write_bytes KiB", "POSTs", "turns posted"], workerRows));
  say("");
  // Duplicate and invalid hooks.
  const h = newHome(c.opts.sizes[Math.min(1, c.opts.sizes.length - 1)]);
  const env = h.env(c.proxy.url, "ak_bench");
  await run(h, [], env); await h.idle(); h.fresh();
  const same = hookPayload({ generation_id: "dup-1" });
  await run(h, ["--hook"], env, same); await h.idle();
  const dup: Run[] = [], invalid: Run[] = [];
  for (let i = 0; i < c.opts.runs; i++) {
    dup.push(await run(h, ["--hook"], env, same)); await h.idle();
    invalid.push(await run(h, ["--hook"], env, hookPayload({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 })));
  }
  say(`Repeated hook for a stored turn (a \`stop\` replay) and a hook with no usage, at ${c.opts.sizes[Math.min(1, c.opts.sizes.length - 1)]} turns:\n`);
  say(table(["input", ...runCols], [["same generation again (still starts a worker)", ...runCells(dup)], ["zero usage (returns before the journal, no worker)", ...runCells(invalid)]]));
  say("");
  h.rm();
}

async function uploader(c: Ctx) {
  say("### Uploader: first import, `--replay`, steady state, journal growth\n");
  say(`Foreground \`cursor.py\` (what the detached worker runs), accept-all stub server, ${c.opts.runs} runs each from a fresh copy of the same seeded journal. "first import" = a target the journal has never uploaded to; "--replay" = the same after a completed upload (it forgets the target); "steady" = nothing new (the usual worker after a hook, minus its turn). Cells are median / max.\n`);
  const rows: string[][] = [], steadyRows: string[][] = [], sizeRows: string[][] = [];
  for (const size of c.opts.sizes) {
    const first: Run[] = [], replay: Run[] = [], steady: Run[] = [];
    let posts = 0, bytes = 0, msgs = 0, repPosts = 0;
    for (let i = 0; i < c.opts.runs; i++) {
      const h = newHome(size);
      const env = h.env(c.proxy.url, "ak_bench");
      c.proxy.reset();
      const r = await run(h, [], env);
      if (r.code !== 0) throw new Error(`first import failed: ${r.stderr}`);
      first.push(r); posts = c.proxy.requests; bytes = c.proxy.bytesIn; msgs = c.proxy.messages;
      const unique = c.proxy.ids.size;
      if (unique !== size || msgs !== size) throw new Error(`first import posted ${msgs} turns (${unique} unique), expected ${size}`);
      for (let k = 0; k < 2; k++) {
        c.proxy.reset();
        const s = await run(h, [], env);
        if (c.proxy.requests !== 0) throw new Error("steady run posted");
        steady.push(s);
      }
      c.proxy.reset();
      const rp = await run(h, ["--replay"], env);
      if (c.proxy.ids.size !== size) throw new Error("replay did not resend everything");
      repPosts = c.proxy.requests; replay.push(rp);
      if (i === 0) {
        const info = dbInfo(h);
        const d = new Database(h.db, { readonly: true });
        const pages = (d.prepare("PRAGMA page_count").pluck().get() as number), free = (d.prepare("PRAGMA freelist_count").pluck().get() as number);
        const plan = (sql: string, ...p: unknown[]) => (d.prepare("EXPLAIN QUERY PLAN " + sql).all(...p) as { detail: string }[]).map((x) => x.detail).join("; ");
        let parts = "";
        try {
          const rowsd = d.prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC").all() as { name: string; bytes: number }[];
          parts = rowsd.map((x) => `${x.name} ${f(x.bytes / 1048576, 1)} MiB`).join(", ");
        } catch { parts = "(dbstat unavailable)"; }
        sizeRows.push([String(size), f(info.db / 1048576, 2), f(info.db / size, 0), String(pages), String(free), parts,
          plan("SELECT identity, revision, payload FROM events WHERE revision > ? ORDER BY revision LIMIT 200", 0), plan("SELECT payload FROM events WHERE identity = ?", "x")]);
        d.close();
      }
      h.rm();
    }
    rows.push([String(size), "first import", ...runCells(first), medMax(first.map((r) => r.readKb), 0), medMax(first.map((r) => r.writeKb), 0), String(posts), f(bytes / 1024, 0)]);
    rows.push([String(size), "--replay", ...runCells(replay), medMax(replay.map((r) => r.readKb), 0), medMax(replay.map((r) => r.writeKb), 0), String(repPosts), f(bytes / 1024, 0)]);
    steadyRows.push([String(size), medMax(steady.map((r) => r.wall)), medMax(steady.map((r) => r.cpu)), medMax(steady.map((r) => r.rssMb)),
      medMax(steady.map((r) => r.readKb), 0), medMax(steady.map((r) => r.writeKb), 0), medMax(steady.map((r) => r.procWrite), 0)]);
  }
  say(table(["journal turns", "run", ...runCols, "rchar KiB", "wchar KiB", "POSTs", "request KiB"], rows));
  say("\nSteady state (nothing new to upload, no network):\n");
  say(table(["journal turns", "wall ms", "CPU ms", "RSS MiB", "rchar KiB", "wchar KiB", "write_bytes KiB"], steadyRows));
  say("\nJournal on disk (WAL checkpointed; one row per turn, the events table plus its identity and revision indexes):\n");
  say(table(["turns", "cursor.db MiB", "bytes / turn", "pages", "free pages", "by table / index", "drain query plan", "hook lookup plan"], sizeRows));
  say("");
}

async function e2e(c: Ctx) {
  say("### First import to the real server\n");
  say("One run per size, a new device key each (the ingest limits are per key and tool: 300 write requests with 5/s refill, 100,000 rows with 100/s refill). The collector is run again, as the next hook would, each time it fails, until the server holds everything. Totals are compared with the journal's.\n");
  const rows: string[][] = [];
  for (const size of c.opts.sizes) {
    const h = newHome(size);
    const key = await c.makeKey();
    const env = h.env(c.proxy.url, key);
    c.proxy.reset({ kind: "real", base: c.realBase });
    const before = await c.serverTotals();
    const t0 = Date.now();
    let runs = 0, cpu = 0, peak = 0, fails = 0;
    for (; runs < 80;) {
      const r = await run(h, [], env);
      runs++; cpu += r.cpu; peak = Math.max(peak, r.rssMb);
      if (r.code === 0 && targets(h)[0]?.revision === maxRevision(h)) break;
      fails++;
      const wait = Math.max(0, (targets(h)[0]?.retry_at ?? 0) * 1000 - Date.now());
      await sleep(wait + 50);
    }
    const t = template(size).expected;
    const after = await c.serverTotals();
    const complete = targets(h)[0]?.revision === maxRevision(h) ? "yes" : "NO (gave up after 80 runs)";
    rows.push([String(size), complete, String(runs), String(fails), JSON.stringify(c.proxy.statuses), String(c.proxy.requests), f((Date.now() - t0) / 1000, 1), f(cpu / 1000, 2), f(peak),
      `${after.tokens - before.tokens} / ${t.tokens}`, `${after.sessions - before.sessions} / ${t.conversations}`]);
    h.rm();
  }
  say(table(["journal turns", "complete", "collector runs", "failed runs", "HTTP statuses", "POSTs", "elapsed s", "CPU s (all runs)", "peak RSS MiB", "server tokens / expected", "server sessions / expected"], rows));
  say("");
}

async function faults(c: Ctx) {
  const n = Math.min(20, Math.max(8, c.opts.hooks));
  say("### Slow, refusing, unreachable and hung servers\n");
  say(`${n} hooks, 250 ms apart (a busy agent), starting from an empty journal. "processes" is the most \`cursor.py\` processes alive at once (sampled every 20 ms: hooks, workers and waiters). Hook wall is median / max. "turns kept" is what the journal holds after the burst; delivery after recovery is checked against the stub.\n`);
  const rows: string[][] = [];
  const cases: { name: string; mode: Mode; url?: string }[] = [
    { name: "healthy (control)", mode: { kind: "stub" } },
    { name: "answers after 3 s", mode: { kind: "delay", ms: 3000 } },
    { name: "429, Retry-After: 2", mode: { kind: "status", status: 429, retryAfter: "2" } },
    { name: "503, no Retry-After (60 s default)", mode: { kind: "status", status: 503 } },
    { name: "connection refused", mode: { kind: "stub" }, url: "http://127.0.0.1:1" },
    { name: "accepts, never answers (hung)", mode: { kind: "hang" } },
  ];
  for (const k of cases) {
    const h = newHome();
    const env = h.env(k.url ?? c.proxy.url, "ak_bench");
    c.proxy.reset(k.mode);
    let peak = 0, sampling = true;
    const sampler = (async () => { while (sampling) { peak = Math.max(peak, h.procs().length); await sleep(20); } })();
    const hookRuns: Run[] = [];
    for (let i = 0; i < n; i++) { hookRuns.push(await run(h, ["--hook"], env, hookPayload())); await sleep(250); }
    const during = peak, reqs = c.proxy.requests;
    let note = "";
    if (k.mode.kind === "hang") {
      // The collector's own timeout is 60 s; release at 20 s to keep the run short.
      await sleep(20000);
      note = `alive at +20 s: ${h.procs().length}`;
      c.proxy.dropHung();
    } else if (k.mode.kind === "delay") await sleep(3500);
    const finished = await h.idle(90000);
    sampling = false; await sampler;
    const workers = h.records().filter((r) => !r.argv.includes("--hook") && r.argv[0] !== "-c");
    const t = targets(h)[0];
    const kept = eventCount(h);
    const retryIn = t && t.retry_at > Date.now() / 1000 ? f(t.retry_at - Date.now() / 1000, 0) + " s" : "-";
    // Recovery: healthy server, retry window over.
    let recovered = "n/a";
    const delivered = c.proxy.ids.size;
    if (k.mode.kind !== "stub" || k.url) {
      c.proxy.reset({ kind: "stub" });
      const heal = h.env(c.proxy.url, "ak_bench");
      const db = new Database(h.db); db.prepare("UPDATE targets SET retry_at = 0").run(); db.close();
      const r = await run(h, [], heal);
      recovered = `${delivered} delivered before, ${c.proxy.ids.size} after (of ${kept}), ${r.code === 0 ? "ok" : "exit " + r.code}`;
    }
    rows.push([k.name, medMax(hookRuns.map((r) => r.wall)), String(hookRuns.filter((r) => r.code !== 0 || r.stdout.trim() !== "{}").length),
      String(during), String(reqs), String(workers.length), medMax(workers.map((r) => (r.user + r.sys) * 1000)), `${kept}/${n}`, retryIn, finished ? "yes" : "NO", recovered + (note ? "; " + note : "")]);
    h.rm();
  }
  say(table(["server", "hook wall ms", "hook failures", "max processes", "POSTs during", "worker runs", "worker CPU ms", "turns kept", "retry_at in", "all exited", "after recovery"], rows));
  say("");
}

async function burst(c: Ctx) {
  say("### Simultaneous hooks and SQLite contention\n");
  say("K hooks started in the same instant (Cursor firing several agents, or a long run's stop events), on a cold home (no journal yet: the schema is created under contention) and a warm one (10,000 turns). Hooks' wall is the slowest and the median of the K. \"stored\" counts the turns now in the journal (K new). Peak processes is sampled every 10 ms. Every turn must reach the server exactly once.\n");
  const rows: string[][] = [];
  const errors = new Map<string, number>();
  const warm = c.opts.sizes.find((s) => s >= 10000) ?? c.opts.sizes.at(-1)!;
  for (const [label, size] of [["cold", 0], [`warm ${warm}`, warm]] as [string, number][]) {
    for (const K of c.opts.bursts) {
      const h = newHome(size);
      const env = h.env(c.proxy.url, "ak_bench");
      c.proxy.reset();
      if (size) { await run(h, [], env); await h.idle(); h.fresh(); }
      c.proxy.reset();
      const base = eventCount(h) ?? 0;
      let peak = 0, sampling = true;
      const sampler = (async () => { while (sampling) { peak = Math.max(peak, h.procs().length); await sleep(10); } })();
      const t0 = performance.now();
      const rs = await Promise.all(Array.from({ length: K }, () => run(h, ["--hook"], env, hookPayload())));
      const burstMs = performance.now() - t0;
      await h.idle();
      sampling = false; await sampler;
      const recs = h.fresh();
      const hookRecs = recs.filter((r) => r.argv.includes("--hook"));
      const workers = recs.filter((r) => !r.argv.includes("--hook"));
      const failures = rs.filter((r) => r.code !== 0 || r.stdout.trim() !== "{}").length;
      const stderrs = rs.filter((r) => r.stderr).length;
      for (const r of rs) if (r.stderr) { const k = `${label} K=${K}: ${r.stderr.trim().split("\n")[0]}`; errors.set(k, (errors.get(k) ?? 0) + 1); }
      const stored = eventCount(h) - base;
      rows.push([label, String(K), medMax(rs.map((r) => r.wall), 0), f(burstMs, 0), String(failures + stderrs), String(peak), String(workers.length),
        f(stats(hookRecs.map((r) => (r.user + r.sys) * 1000)).sum, 0), f(stats(workers.map((r) => (r.user + r.sys) * 1000)).sum, 0),
        `${stored}/${K}`, `${c.proxy.ids.size}/${K} (${c.proxy.requests} POSTs)`]);
      h.rm();
    }
  }
  const showErrors = () => { if (errors.size) say("\nHook errors (stderr, one line each): " + [...errors].map(([k, n]) => `${n} x "${k}"`).join("; ") + "\n"); };
  say(table(["journal", "K hooks", "hook wall ms (med / max)", "burst total ms", "hook failures", "peak processes", "workers run", "hooks CPU ms (sum)", "workers CPU ms (sum)", "stored", "unique turns at server"], rows));
  showErrors();
  say("");

  // Hooks while a big upload is running.
  const big = c.opts.sizes.at(-1)!;
  const rounds = Math.max(3, Math.min(c.opts.runs, 5));
  say(`Hooks while the uploader is running a full import of ${big} turns (10 hooks per round, 300 ms apart, ${rounds} rounds), against hooks on the same journal when idle. The upload talks to the accept-all stub, so its reads and its per-batch target update are what contend with the hooks' write transactions.\n`);
  const idleW: number[] = [], busyW: number[] = [], busyFail: number[] = [], uploadWall: number[] = [], uploadCpu: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const h = newHome(big);
    const env = h.env(c.proxy.url, "ak_bench");
    c.proxy.reset();
    for (let i = 0; i < 10; i++) { const r = await run(h, ["--hook"], env, hookPayload({ generation_id: `idle-${round}-${i}` })); idleW.push(r.wall); await sleep(300); }
    await h.idle();
    // Forget the target: a full import next, while hooks fire.
    const d = new Database(h.db); d.prepare("DELETE FROM targets").run(); d.close();
    c.proxy.reset();
    const up = run(h, [], env);
    await sleep(500);
    let bad = 0;
    for (let i = 0; i < 10; i++) { const r = await run(h, ["--hook"], env, hookPayload({ generation_id: `busy-${round}-${i}` })); busyW.push(r.wall); if (r.code !== 0 || r.stderr || r.stdout.trim() !== "{}") bad++; await sleep(300); }
    busyFail.push(bad);
    const u = await up; uploadWall.push(u.wall); uploadCpu.push(u.cpu);
    await h.idle();
    if (c.proxy.ids.size < big + 10) throw new Error(`only ${c.proxy.ids.size} turns delivered while hooks ran`);
    h.rm();
  }
  say(table(["state", "hook wall ms (median / p95 / max)", "failed hooks", "upload wall ms", "upload CPU ms"], [
    ["idle", `${f(stats(idleW).med)} / ${f(stats(idleW).p95)} / ${f(stats(idleW).max)}`, "0", "-", "-"],
    ["during a full import", `${f(stats(busyW).med)} / ${f(stats(busyW).p95)} / ${f(stats(busyW).max)}`, String(busyFail.reduce((a, b) => a + b, 0)), medMax(uploadWall, 0), medMax(uploadCpu, 0)],
  ]));
  say("");
}

// --- main ----------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).slice(0, 26).map((l) => l.slice(3)).join("\n"));
    return;
  }
  if (process.platform !== "linux") throw new Error("this benchmark reads /proc and needs Linux (Windows and macOS are not measured)");
  if (opts.script) SCRIPT = opts.script;
  const wanted = (s: string) => opts.only.length === 0 || opts.only.includes(s);
  const root = fs.mkdtempSync(path.join(opts.dir, "bench-cursor-"));
  templateRoot = path.join(root, "templates"); scratch = path.join(root, "homes");
  fs.mkdirSync(templateRoot, { recursive: true }); fs.mkdirSync(path.join(root, "site"), { recursive: true });
  fs.writeFileSync(path.join(root, "site", "sitecustomize.py"), SITE);
  // homes live under <root>/homes/hN/x, the site dir is found one level up from x: link it
  fs.mkdirSync(scratch, { recursive: true });
  fs.symlinkSync(path.join(root, "site"), path.join(scratch, "site"));
  // Home.env() looks for ../site relative to the home's directory: <scratch>/hN/x -> <scratch>/hN/site
  const origHome = Home.prototype.env;
  Home.prototype.env = function (this: Home, url: string, key: string) {
    const e = origHome.call(this, url, key); e.PYTHONPATH = path.join(root, "site"); return e;
  };

  // Server: the test harness's real server on a temp database (never the real one).
  const helpers: any = await import(pathToFileURL(path.join(ROOT, "test", "helpers.js")).href);
  const server = await helpers.startServer();
  const proxy = new Proxy();
  await proxy.listen();
  const ctx: Ctx = { opts, proxy, realBase: server.base,
    // Seeding a big journal takes longer than the server's keep-alive: the first request after it may hit a closed socket.
    makeKey: async () => {
      for (let attempt = 0; ; attempt++) {
        try { return (await helpers.newDevice(server.base, "bench-" + Math.random().toString(36).slice(2))).key; } catch (e) { if (attempt >= 2) throw e; }
      }
    },
    serverTotals: async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const s = (await helpers.req(server.base, "GET", "/api/u/admin/summary?tool=cursor")).json.total;
          return { tokens: s.tokens, sessions: s.sessions };
        } catch (e) { if (attempt >= 2) throw e; }
      }
    } };

  const py = execFileSync(PYTHON, ["-c", "import sys,sqlite3;print(sys.version.split()[0], 'sqlite', sqlite3.sqlite_version)"], { encoding: "utf8" }).trim();
  const cpu = fs.readFileSync("/proc/cpuinfo", "utf8").match(/model name\s*:\s*(.+)/)?.[1] ?? "unknown";
  const mount = fs.readFileSync("/proc/mounts", "utf8").split("\n").map((l) => l.split(" ")).filter((m) => m[1] && (root + "/").startsWith(m[1] === "/" ? "/" : m[1] + "/")).sort((a, b) => b[1].length - a[1].length)[0];
  const commit = (() => { try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } })();
  say("## Environment\n");
  say(table(["item", "value"], [
    ["date", new Date().toISOString()], ["commit", `${commit}, collector VERSION ${fs.readFileSync(SCRIPT, "utf8").match(/^VERSION = (\d+)/m)?.[1]}`],
    ["OS", `${os.type()} ${os.release()} ${os.arch()}`], ["CPU", `${cpu}, ${os.cpus().length} threads`],
    ["memory", `${f(os.totalmem() / 2 ** 30)} GiB`], ["load average at start", os.loadavg().map((x) => f(x, 2)).join(" ")],
    ["Python", py], ["Node", process.version], ["work directory", `${root} on ${mount?.[2] ?? "?"} (${mount?.[0] ?? "?"})`],
    ["options", `sizes ${opts.sizes.join(",")}, runs ${opts.runs}, hooks ${opts.hooks}${opts.quick ? ", quick" : ""}`],
  ]));
  say("\nSQLite journal settings are the collector's own (WAL, synchronous FULL, busy timeout 2 s). Windows and macOS are not measured by this script.\n");
  say("Seeded journals: " + opts.sizes.map((n) => `${n} turns (${Math.ceil(n / 20)} conversations, 4 models, mixed cache counts)`).join("; ") + ".\n");

  try {
    if (wanted("floor")) await floor(ctx);
    if (wanted("hooks")) await hooks(ctx);
    if (wanted("uploader")) await uploader(ctx);
    if (wanted("e2e")) await e2e(ctx);
    if (wanted("faults")) await faults(ctx);
    if (wanted("burst")) await burst(ctx);
    say(`Load average at end: ${os.loadavg().map((x) => f(x, 2)).join(" ")}.`);
  } finally {
    proxy.close();
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
    if (opts.out) fs.writeFileSync(opts.out, out.join("\n") + "\n");
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
