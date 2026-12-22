// Codex collector overhead benchmark (issue #242, part of #194).
//
//   node scripts/bench/codex.ts                 # the full run (about 10 minutes)
//   node scripts/bench/codex.ts --quick         # 2 repetitions, small datasets
//   node scripts/bench/codex.ts --only hook,import --reps 5 --json out.json
//   node scripts/bench/codex.ts --collector /path/to/older/codex.py   # compare versions
//
// Measures collectors/codex.py on Linux (it reads /proc; Windows and macOS are
// not measured, see the issue). Everything happens in a temporary directory:
// a HOME and CODEX_HOME made of synthetic rollouts, a throwaway real server
// (the test harness, test/helpers.js, with the real rate limits) and a small
// counting proxy in front of it that also plays the slow, refusing and
// unresponsive server. The real home is never read or written.
//
// What is measured, and how:
// - collector processes run under a tiny Python wrapper (runpy, same code path
//   as `python3 ai-activity-codex.py`) that reports its own CPU time
//   (getrusage: user and system), peak RSS (ru_maxrss) and /proc/self/io
//   (rchar/wchar: bytes passed to read/write calls, page cache included;
//   read_bytes/write_bytes: bytes that reached the storage layer). The
//   interpreter's own start-up is included, and shown as the "baseline" row.
// - the hook commands (README.md's `setsid -f ...; echo '{}'` and the macOS
//   `--hook`) are timed until the hook command returns, with the CPU of the
//   processes the hook waited for; the detached worker they start is
//   measured apart (it is the same as running the script without --hook).
// - network: every request goes through the proxy, which counts requests,
//   request bytes and statuses per device key.
// - wall clock is noisy when other jobs share the machine: CPU time and peak
//   RSS are the figures to compare; the tables give the median and the maximum
//   of the repetitions.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
// @ts-ignore: untyped JS test harness (boots the real server)
import { fakeGithub, startServer, newDevice, collectorTarget } from "../../test/helpers.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PYTHON = process.env.PYTHON || "python3";

// ---------------------------------------------------------------- arguments

interface Args { reps: number; quick: boolean; only: string[] | null; json: string | null; keep: boolean; tmp: string; collector: string }

function parseArgs(argv: string[]): Args {
  const args: Args = { reps: 5, quick: false, only: null, json: null, keep: false, tmp: os.tmpdir(), collector: path.join(ROOT, "collectors", "codex.py") };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--reps") args.reps = Math.max(1, Number(value()));
    else if (flag === "--quick") { args.quick = true; args.reps = 2; }
    else if (flag === "--only") args.only = value().split(",");
    else if (flag === "--json") args.json = value();
    else if (flag === "--tmp") args.tmp = value();
    else if (flag === "--collector") args.collector = path.resolve(value());
    else if (flag === "--keep") args.keep = true;
    else if (flag === "--help" || flag === "-h") {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(0, 30)
        .filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
      console.log("\nscenarios: hook, import, steady, scale, big, many, failures, limit, concurrent, waiter");
      process.exit(0);
    } else throw new Error(`unknown argument ${flag}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
/** The collector under test (--collector: another copy, to compare versions). */
const SCRIPT = fs.readFileSync(args.collector, "utf8");
const wants = (name: string) => !args.only || args.only.includes(name);
if (process.platform !== "linux") {
  console.error("This benchmark reads /proc and only runs on Linux (Windows and macOS are not measured).");
  process.exit(2);
}

// ------------------------------------------------------------------ helpers

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
}
const max = (v: number[]) => (v.length ? Math.max(...v) : NaN);

/** "median / max" of a column, formatted. */
function mm(v: number[], digits = 0, scale = 1): string {
  const f = (x: number) => (x / scale).toFixed(digits);
  return v.length === 0 ? "-" : v.length === 1 ? f(v[0]) : `${f(median(v))} / ${f(max(v))}`;
}

interface Metrics {
  wall: number; // ms, spawn to exit, seen from outside
  cpu: number; // ms, user + system
  user: number;
  sys: number;
  rss: number; // peak resident set, KiB
  rchar: number; wchar: number; readBytes: number; writeBytes: number;
  exit: number;
  requests: number; reqBytes: number;
  statuses: Record<string, number>;
  stderr: string;
}

type Table = { title: string; head: string[]; rows: string[][]; notes?: string[] };
const tables: Table[] = [];
const results: Record<string, unknown> = {};

function emit(t: Table) {
  tables.push(t);
  console.log(`\n### ${t.title}\n`);
  console.log(`| ${t.head.join(" | ")} |`);
  console.log(`|${t.head.map(() => "---").join("|")}|`);
  for (const r of t.rows) console.log(`| ${r.join(" | ")} |`);
  for (const n of t.notes ?? []) console.log(`\n${n}`);
}

/** The standard columns of a set of runs of one thing. "med / max" cells. */
function summarize(label: string, runs: Metrics[]): string[] {
  const col = (f: (m: Metrics) => number) => runs.map(f);
  const statuses: Record<string, number> = {};
  for (const r of runs) for (const [k, v] of Object.entries(r.statuses)) statuses[k] = (statuses[k] ?? 0) + v;
  return [
    label,
    String(runs.length),
    mm(col((m) => m.wall), 0),
    mm(col((m) => m.cpu), 0),
    mm(col((m) => m.rss), 1, 1024),
    mm(col((m) => m.rchar), 2, 1048576),
    mm(col((m) => m.wchar), 1, 1024),
    mm(col((m) => m.requests), 0),
    mm(col((m) => m.reqBytes), 1, 1024),
    [...new Set(runs.map((m) => m.exit))].join(","),
    Object.keys(statuses).length ? Object.entries(statuses).map(([k, v]) => `${k}x${v}`).join(" ") : "-",
  ];
}
const HEAD = ["case", "runs", "wall ms", "CPU ms (user+sys)", "peak RSS MiB", "rchar MiB", "wchar KiB", "requests", "request KiB", "exit", "statuses (all runs)"];
const NOTE_COLS = "Cells are median / max over the runs. rchar/wchar are bytes passed to read/write calls (page cache included), the interpreter's own reads included (see the baseline row).";

// ------------------------------------------------------------------- proxy

type Mode =
  | { kind: "pass" }
  | { kind: "status"; code: number; retryAfter?: number }
  | { kind: "hang" }
  | { kind: "delay"; ms: number };

interface KeyStats { requests: number; reqBytes: number; statuses: Record<string, number>; times: number[] }

/**
 * A counting proxy between the collectors and the real server. The device key
 * in the Authorization header says whose traffic it is (each home has its own
 * key), which upstream to use and which behaviour to play.
 */
class CountingProxy {
  servers: http.Server[] = [];
  sockets = new Set<net.Socket>();
  upstream = new Map<string, string>();
  mode = new Map<string, Mode>();
  stats = new Map<string, KeyStats>();
  url = "";

  /** Listens on a port (0: any); the first call gives `url`. */
  async listenOn(port = 0): Promise<number> {
    const server = http.createServer((q, s) => void this.handle(q, s));
    server.on("connection", (c) => { this.sockets.add(c); c.on("close", () => this.sockets.delete(c)); });
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
    this.servers.push(server);
    return (server.address() as net.AddressInfo).port;
  }
  async start() { this.url = `http://127.0.0.1:${await this.listenOn()}`; }
  stop() { for (const c of this.sockets) c.destroy(); for (const s of this.servers) s.close(); }
  stat(key: string): KeyStats {
    let s = this.stats.get(key);
    if (!s) this.stats.set(key, (s = { requests: 0, reqBytes: 0, statuses: {}, times: [] }));
    return s;
  }
  snapshot(key: string): KeyStats {
    const s = this.stat(key);
    return { requests: s.requests, reqBytes: s.reqBytes, statuses: { ...s.statuses }, times: [] };
  }
  delta(key: string, before: KeyStats) {
    const s = this.stat(key);
    const statuses: Record<string, number> = {};
    for (const [k, v] of Object.entries(s.statuses)) if (v - (before.statuses[k] ?? 0) > 0) statuses[k] = v - (before.statuses[k] ?? 0);
    return { requests: s.requests - before.requests, reqBytes: s.reqBytes - before.reqBytes, statuses };
  }
  private async handle(q: http.IncomingMessage, s: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of q) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const key = String(q.headers.authorization ?? "").replace(/^Bearer /, "");
    const stat = this.stat(key);
    stat.requests++;
    stat.reqBytes += body.length;
    const done = (code: number) => { stat.statuses[code] = (stat.statuses[code] ?? 0) + 1; };
    const mode = this.mode.get(key) ?? { kind: "pass" };
    if (mode.kind === "hang") { stat.statuses.hang = (stat.statuses.hang ?? 0) + 1; return; } // never answered
    if (mode.kind === "status") {
      done(mode.code);
      s.writeHead(mode.code, { "content-type": "application/json", ...(mode.retryAfter ? { "retry-after": String(mode.retryAfter) } : {}) });
      s.end(JSON.stringify({ error: "bench" }));
      return;
    }
    if (mode.kind === "delay") await sleep(mode.ms);
    const upstream = new URL(this.upstream.get(key) ?? "");
    const r = http.request({ host: upstream.hostname, port: upstream.port, path: q.url, method: q.method,
      headers: { ...q.headers, host: upstream.host, connection: "close" } }, (res) => {
      done(res.statusCode ?? 0);
      s.writeHead(res.statusCode ?? 502, res.headers);
      res.pipe(s);
    });
    r.on("error", () => { done(502); s.writeHead(502); s.end(); });
    r.end(body);
  }
}

// ------------------------------------------------------------------ servers

interface Srv { base: string; dbPath: string; stop: () => Promise<void> }
interface Account { srv: Srv; key: string }
const servers: Srv[] = [];

async function newAccount(proxy: CountingProxy, srv?: Srv): Promise<Account> {
  srv ??= (await startServer()) as Srv;
  if (!servers.includes(srv)) servers.push(srv);
  const key: string = (await newDevice(srv.base, "bench")).key;
  proxy.upstream.set(key, srv.base);
  return { srv, key };
}
async function stopServer(srv: Srv) {
  servers.splice(servers.indexOf(srv), 1);
  await srv.stop();
}

/** What the server stored for the Codex tool. */
function stored(srv: Srv): { rows: number; tokens: number } {
  const db = new Database(srv.dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens
      FROM usage_events WHERE tool = 'codex'`).get() as { rows: number; tokens: number };
  } finally { db.close(); }
}

// ----------------------------------------------------------------- datasets

interface Dataset { name: string; dir: string; files: number; responses: number; tokens: number; bytes: number; description: string }

const NOISE_TEXT = "total 48\ndrwxr-xr-x  7 user user 4096 Sep 20 10:00 src\n-rw-r--r--  1 user user 1337 Sep 20 10:00 README.md\n";
let uuidSeq = 0;
const uuid = () => `019e${(++uuidSeq).toString(16).padStart(4, "0")}-0000-7000-8000-${(++uuidSeq).toString(16).padStart(12, "0")}`;

/**
 * Rollouts shaped like Codex's own: session_meta, turn_context, then per
 * response a user message, a function call and its output (the "noise": what
 * a real rollout is mostly made of, `noise` bytes of output per response), the
 * token_usage_record and the token_count with the rate limits.
 */
function makeDataset(root: string, name: string, o: { files: number; responses: number; noise: number; archived?: number; description: string }): Dataset {
  const dir = path.join(root, "datasets", name);
  fs.mkdirSync(path.join(dir, "archived_sessions"), { recursive: true });
  const perFile = Math.floor(o.responses / o.files);
  const t0 = Date.now() - 3 * 86400_000;
  const noise = JSON.stringify(NOISE_TEXT.repeat(Math.ceil(o.noise / NOISE_TEXT.length)).slice(0, o.noise));
  let tokens = 0, bytes = 0, seq = 0;
  for (let f = 0; f < o.files; f++) {
    const session = uuid();
    const archived = f < (o.archived ?? 0);
    const day = new Date(t0 + f * 60_000);
    const stamp = day.toISOString().replace(/\.\d+Z$/, "").replaceAll(":", "-");
    const folder = archived ? path.join(dir, "archived_sessions")
      : path.join(dir, "sessions", String(day.getUTCFullYear()), String(day.getUTCMonth() + 1).padStart(2, "0"), String(day.getUTCDate()).padStart(2, "0"));
    fs.mkdirSync(folder, { recursive: true });
    const fd = fs.openSync(path.join(folder, `rollout-${stamp}-${session}.jsonl`), "w");
    let buf: string[] = [], size = 0, ts = t0 + f * 60_000;
    const push = (type: string, payload: string) => {
      const line = `{"timestamp":"${new Date(ts).toISOString()}","type":"${type}","payload":${payload}}\n`;
      ts += 2000;
      buf.push(line);
      size += line.length;
      if (size > 1 << 20) { fs.writeSync(fd, buf.join("")); bytes += size; buf = []; size = 0; }
    };
    push("session_meta", JSON.stringify({ id: session, session_id: session, originator: "Codex Desktop", cli_version: "0.153.4", model_provider: "openai" }));
    push("turn_context", JSON.stringify({ turn_id: "turn-1", model: "gpt-6-astra" }));
    for (let i = 0; i < perFile; i++, seq++) {
      const input = 1000 + (seq % 50) * 10, cached = 800 + (seq % 20) * 5, output = 50 + (seq % 30);
      tokens += input + output;
      const usage = { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output };
      push("response_item", JSON.stringify({ type: "message", role: "user", content: [{ type: "input_text", text: "please run the tests and fix what fails" }] }));
      push("response_item", `{"type":"function_call","name":"shell","arguments":"{\\"command\\":[\\"ls\\",\\"-la\\"]}","call_id":"call_${seq}"}`);
      push("response_item", `{"type":"function_call_output","call_id":"call_${seq}","output":${noise}}`);
      push("token_usage_record", JSON.stringify({ thread_id: session, session_id: session, turn_id: "turn-1", response_id: `resp_${session.slice(0, 8)}_${seq}`,
        usage, thread_token_usage: { ...usage, total_tokens: (i + 1) * (input + output) } }));
      push("event_msg", JSON.stringify({ type: "token_count",
        rate_limits: { limit_id: "codex", primary: { used_percent: 10 + (seq % 80), window_minutes: 300, resets_at: Math.floor(ts / 1000) + 3600 },
          secondary: { used_percent: 40, window_minutes: 10080, resets_at: Math.floor(ts / 1000) + 86400 }, plan_type: "plus" },
        info: { last_token_usage: usage, total_token_usage: { ...usage, total_tokens: (i + 1) * (input + output) }, model_context_window: 200000 } }));
    }
    fs.writeSync(fd, buf.join(""));
    bytes += size;
    fs.closeSync(fd);
  }
  return { name, dir, files: o.files, responses: perFile * o.files, tokens, bytes, description: o.description };
}

/**
 * Rollouts with only a header line: nothing to send, one state entry each,
 * laid out as Codex does (sessions/YYYY/MM/DD/, eight rollouts a day here).
 */
function makeEmptyFiles(root: string, name: string, files: number): Dataset {
  const dir = path.join(root, "datasets", name);
  let bytes = 0;
  for (let f = 0; f < files; f++) {
    const day = new Date(Date.UTC(2020, 0, 1) + Math.floor(f / 8) * 86400_000);
    const [y, m, d] = day.toISOString().slice(0, 10).split("-");
    const folder = path.join(dir, "sessions", y, m, d);
    if (f % 8 === 0) fs.mkdirSync(folder, { recursive: true });
    const session = uuid();
    const line = `{"timestamp":"${y}-${m}-${d}T10:00:00.000Z","type":"session_meta","payload":{"id":"${session}","originator":"Codex Desktop","model_provider":"openai"}}\n`;
    fs.writeFileSync(path.join(folder, `rollout-${y}-${m}-${d}T10-${String(f % 8).padStart(2, "0")}-00-${session}.jsonl`), line);
    bytes += line.length;
  }
  fs.mkdirSync(path.join(dir, "archived_sessions"), { recursive: true });
  return { name, dir, files, responses: 0, tokens: 0, bytes, description: "header-only rollouts" };
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

/** Appends `n` responses to a rollout; returns the tokens they carry. */
function appendResponses(file: string, n: number, tag: string): number {
  const session = path.basename(file).slice(-42, -6);
  let tokens = 0, out = "";
  for (let i = 0; i < n; i++) {
    const input = 1200 + i, output = 60;
    tokens += input + output;
    const ts = new Date().toISOString();
    const usage = { input_tokens: input, cached_input_tokens: 1000, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output };
    out += JSON.stringify({ timestamp: ts, type: "token_usage_record", payload: { thread_id: session, session_id: session, turn_id: "turn-2", response_id: `resp_new_${tag}_${i}`, usage } }) + "\n";
    out += JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage, model_context_window: 200000 } } }) + "\n";
  }
  fs.appendFileSync(file, out);
  return tokens;
}

// -------------------------------------------------------------------- homes

const MEASURE_PY = `
import json, os, resource, runpy, sys, time
script, out, *rest = sys.argv[1:]
sys.argv = [script, *rest]
code = 0
try:
    runpy.run_path(script, run_name="__main__")
except SystemExit as e:
    code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
sys.stdout.flush()
sys.stderr.flush()
r = resource.getrusage(resource.RUSAGE_SELF)
io = {}
for line in open("/proc/self/io"):
    k, v = line.split(":")
    io[k] = int(v)
json.dump({"user": r.ru_utime, "sys": r.ru_stime, "rss": r.ru_maxrss, "exit": code, "io": io}, open(out, "w"))
`;

// Runs a shell command the way a hook runs it (payload on stdin) and reports
// how long it took and the CPU of what it waited for (sh, setsid): not of
// the detached worker, which nobody waits for.
const HOOKRUN_PY = `
import json, resource, subprocess, sys, time
cmd, out, payload = sys.argv[1:4]
t = time.perf_counter()
p = subprocess.run(["sh", "-c", cmd], input=payload.encode(), capture_output=True)
wall = time.perf_counter() - t
r = resource.getrusage(resource.RUSAGE_CHILDREN)
json.dump({"wall": wall * 1000, "user": r.ru_utime, "sys": r.ru_stime, "rss": r.ru_maxrss, "exit": p.returncode, "stdout": p.stdout.decode()}, open(out, "w"))
`;

// Holds a lock like a running collector does, until told to stop or time is up.
const HOLD_PY = `
import fcntl, os, sys, time
f = open(sys.argv[1], "a+b")
fcntl.flock(f, fcntl.LOCK_EX)
print("held", flush=True)
time.sleep(float(sys.argv[2]))
`;

class Home {
  dir: string;
  codexHome: string;
  key = "";
  base = "";
  constructor(root: string, name: string, codexHome?: string) {
    this.dir = path.join(root, "homes", name);
    this.codexHome = codexHome ?? path.join(this.dir, ".codex");
    fs.mkdirSync(path.join(this.dir, ".codex"), { recursive: true });
  }
  get script() { return path.join(this.dir, ".codex", "ai-activity-codex.py"); }
  get cache() { return path.join(this.dir, ".cache", "ai-activity"); }
  get env(): Record<string, string> {
    return { PATH: process.env.PATH ?? "", HOME: this.dir, USERPROFILE: this.dir, CODEX_HOME: this.codexHome, TZ: "IST-5:30", LC_ALL: "C.UTF-8" };
  }
  /** Points the installed copy at a server and key (what the README says to edit). */
  install(base: string, key: string, source = SCRIPT) {
    this.key = key;
    this.base = base;
    fs.writeFileSync(this.script, source.replace("<server>", base).replace("<device key>", key));
  }
  /** The state of this home's current target. */
  state(): { bytes: number; files: number } | null {
    const file = path.join(this.cache, "codex.json");
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const mine = parsed.targets?.[collectorTarget(this.base, this.key)] ?? {};
    return { bytes: fs.statSync(file).size, files: Object.keys(mine).filter((k) => k !== "fields").length };
  }
  /** As if the wait after a failed upload were over (no-op for collectors before v5, which have none). */
  endBackoff() { fs.rmSync(path.join(this.cache, "codex-retry.json"), { force: true }); }
  /** Collector processes of this home still alive. */
  alive(): number { return collectorProcesses(this.dir); }
  async idle(ms = 60_000) {
    const end = Date.now() + ms;
    while (this.alive() > 0 && Date.now() < end) await sleep(50);
  }
}

/** Processes running a collector script of that home (not the benchmark's own wrappers). */
function collectorProcesses(homeDir: string): number {
  let n = 0;
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (cmd.includes("ai-activity-codex.py") && cmd.includes(homeDir) && !cmd.includes("measure.py") && !cmd.includes("hookrun.py")) n++;
    } catch { /* gone */ }
  }
  return n;
}

let bench: { root: string; measure: string; hookrun: string; hold: string; proxy: CountingProxy };
let outSeq = 0;

function spawnWrapped(home: Home, scriptArgs: string[], extra?: { script?: string; env?: Record<string, string> }): Promise<Metrics> {
  const out = path.join(bench.root, `m-${++outSeq}.json`);
  const before = bench.proxy.snapshot(home.key);
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const p = spawn(PYTHON, [bench.measure, extra?.script ?? home.script, out, ...scriptArgs],
      { env: { ...home.env, ...extra?.env }, stdio: ["ignore", "ignore", "pipe"], cwd: home.dir });
    let stderr = "";
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("error", reject);
    p.on("exit", () => {
      const wall = performance.now() - t0;
      const m = JSON.parse(fs.readFileSync(out, "utf8"));
      fs.rmSync(out);
      const net = bench.proxy.delta(home.key, before);
      resolve({
        wall, cpu: (m.user + m.sys) * 1000, user: m.user * 1000, sys: m.sys * 1000, rss: m.rss, exit: m.exit,
        rchar: m.io.rchar, wchar: m.io.wchar, readBytes: m.io.read_bytes, writeBytes: m.io.write_bytes,
        requests: net.requests, reqBytes: net.reqBytes, statuses: net.statuses, stderr: stderr.trim().slice(0, 300),
      });
    });
  });
}

/** One worker run (the script without flags: what a detached worker does). */
const worker = (home: Home, extra?: { script?: string }) => spawnWrapped(home, [], extra);

interface HookRun { wall: number; cpu: number; rss: number }
/** A hook command as Codex runs it; resolves when the command returns (the worker may still run). */
function hookCommand(home: Home, cmd: string): Promise<HookRun> {
  const out = path.join(bench.root, `h-${++outSeq}.json`);
  return new Promise((resolve, reject) => {
    const p = spawn(PYTHON, [bench.hookrun, cmd, out, JSON.stringify({ session_id: "s", hook_event_name: "PostToolUse", turn_id: "t" })],
      { env: home.env, stdio: "ignore", cwd: home.dir });
    p.on("error", reject);
    p.on("exit", () => {
      const m = JSON.parse(fs.readFileSync(out, "utf8"));
      fs.rmSync(out);
      if (m.exit !== 0 || m.stdout.trim() !== "{}") return reject(new Error(`hook failed: ${JSON.stringify(m)}`));
      resolve({ wall: m.wall, cpu: (m.user + m.sys) * 1000, rss: m.rss });
    });
  });
}
const SETSID_HOOK = "setsid -f python3 ~/.codex/ai-activity-codex.py >/dev/null 2>&1 </dev/null; echo '{}'"; // README.md, Linux
// The benchmark's Python may not be on PATH as python3: same command, its interpreter.
const setsidHook = () => SETSID_HOOK.replace("python3", PYTHON);

/** Holds a lock file of this home's cache for `seconds`; resolves once it is held. */
async function holdLock(home: Home, name: string, seconds: number) {
  fs.mkdirSync(home.cache, { recursive: true });
  const p = spawn(PYTHON, [bench.hold, path.join(home.cache, name), String(seconds)], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((r) => p.stdout.once("data", () => r()));
  return { release: () => p.kill() };
}

async function ready(label: string, f: () => Promise<void>) {
  const t = Date.now();
  process.stderr.write(`[${((t - startedAt) / 1000).toFixed(0)}s] ${label}\n`);
  await f();
}
const startedAt = Date.now();

function check(ok: boolean, what: string) {
  if (!ok) { console.error(`CHECK FAILED: ${what}`); checks.push(what); }
}
const checks: string[] = [];

/** A fresh home on a fresh server and key, pointed at the dataset, installed. */
async function freshHome(name: string, ds: Dataset | null, opts: { codexHome?: string } = {}): Promise<{ home: Home; acc: Account }> {
  const acc = await newAccount(bench.proxy);
  const home = new Home(bench.root, name, opts.codexHome ?? ds?.dir);
  home.install(bench.proxy.url, acc.key);
  return { home, acc };
}

// ---------------------------------------------------------------- scenarios

async function main() {
  const root = fs.mkdtempSync(path.join(args.tmp, "ai-activity-bench-codex-"));
  const proxy = new CountingProxy();
  await proxy.start();
  await fakeGithub(); // before scenarios that boot their servers in parallel
  fs.writeFileSync(path.join(root, "measure.py"), MEASURE_PY);
  fs.writeFileSync(path.join(root, "hookrun.py"), HOOKRUN_PY);
  fs.writeFileSync(path.join(root, "hold.py"), HOLD_PY);
  bench = { root, measure: path.join(root, "measure.py"), hookrun: path.join(root, "hookrun.py"), hold: path.join(root, "hold.py"), proxy };
  const reps = args.reps;
  const q = args.quick;

  let commit = "unknown";
  try { commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch { /* not a checkout */ }
  const cpu = os.cpus();
  const env = [
    ["date (UTC)", new Date().toISOString()],
    ["commit", `${commit}, collector VERSION ${SCRIPT.match(/^VERSION = (\d+)$/m)?.[1]}`],
    ["OS", `${os.type()} ${os.release()} ${os.arch()}`],
    ["CPU", `${cpu[0]?.model} x ${cpu.length}`],
    ["memory", `${(os.totalmem() / 2 ** 30).toFixed(1)} GiB total, ${(os.freemem() / 2 ** 30).toFixed(1)} GiB free at start`],
    ["load average at start (1/5/15 min)", os.loadavg().map((x) => x.toFixed(2)).join(" / ")],
    ["Python", execFileSync(PYTHON, ["--version"], { encoding: "utf8" }).trim()],
    ["Node (benchmark and server)", process.version],
    ["storage", `temp directory ${root}`],
    ["server", "real server (test/helpers.js startServer), real rate limits, fresh database per server"],
    ["repetitions", `${reps}${q ? " (--quick)" : ""}`],
  ];
  console.log("## Environment\n");
  for (const [k, v] of env) console.log(`- ${k}: ${v}`);

  // ----------------------------------------------------------- datasets
  const sizes = q ? { s: 100, m: 400, l: 2000, xl: 5000, bigMb: 20 } : { s: 100, m: 1000, l: 10000, xl: 50000, bigMb: 160 };
  const needed = (name: string) => wants(name);
  const data: Record<string, Dataset> = {};
  const gen = (name: string, o: Parameters<typeof makeDataset>[2]) => { data[name] = makeDataset(root, name, o); };
  if (needed("hook") || needed("import") || needed("steady") || needed("failures") || needed("limit") || needed("concurrent") || needed("waiter")) {
    gen("s100", { files: 5, responses: sizes.s, noise: 2000, archived: 2, description: "5 rollouts, 2 of them archived" });
    gen("m1000", { files: 25, responses: sizes.m, noise: 2000, archived: 5, description: "25 rollouts, 5 archived" });
  }
  if (needed("import") || needed("steady")) gen("l10000", { files: 100, responses: sizes.l, noise: 2000, archived: 20, description: "100 rollouts, 20 archived" });
  if (needed("import")) gen("xl50000", { files: 20, responses: sizes.xl, noise: 2000, description: "20 rollouts of 2,500 responses" });
  if (needed("big")) {
    const responses = Math.round((sizes.bigMb * 2 ** 20) / 16500);
    gen("big1", { files: 1, responses, noise: 16000, description: `one rollout, ${responses} responses with 16 KB of tool output each` });
  }
  const datasetRows = Object.values(data).map((d) => [d.name, d.description, String(d.files), String(d.responses),
    (d.bytes / 2 ** 20).toFixed(1), (d.bytes / Math.max(d.responses, 1) / 1024).toFixed(1)]);
  if (datasetRows.length) {
    emit({ title: "Datasets (synthetic, generated by this script)", head: ["name", "shape", "rollouts", "responses (token_usage_record + token_count)", "size MiB", "KiB per response"], rows: datasetRows,
      notes: ["Every response is a user message, a function call, its output (2 KB, or 16 KB for `big1`), a token_usage_record and a token_count carrying both rate limits: about 3 KB of rollout per response in the normal datasets. Real rollouts vary widely (long tool outputs make them much bigger per response); `big1` covers that end."] });
  }

  // ------------------------------------------------------------- baseline
  if (wants("hook") || wants("waiter")) await ready("baseline and hooks", async () => {
    const empty = path.join(root, "empty.py");
    fs.writeFileSync(empty, "");
    const { home, acc } = await freshHome("hooks", data.s100);
    const baseline: Metrics[] = [];
    for (let i = 0; i < reps; i++) baseline.push(await spawnWrapped(home, [], { script: empty }));
    // Import once (first run), then every hook below finds nothing new.
    const first = await worker(home);
    check(first.exit === 0, "hook scenario import exit 0");
    check(stored(acc.srv).rows === data.s100.responses, "hook scenario: every response stored once");
    const rows: string[][] = [];
    // Another run holds the waiter lock: the run exits at once (what most hooks of a burst cost).
    const held = await holdLock(home, "codex-waiter.lock", 60);
    const loser: Metrics[] = [];
    for (let i = 0; i < reps; i++) loser.push(await worker(home));
    held.release();
    await sleep(100);
    const idle: Metrics[] = [];
    for (let i = 0; i < reps; i++) idle.push(await worker(home));
    if (wants("hook")) {
      const N = q ? 5 : 20;
      const setsid: HookRun[] = [], plain: HookRun[] = [];
      for (let i = 0; i < N; i++) { setsid.push(await hookCommand(home, setsidHook())); await home.idle(); }
      for (let i = 0; i < N; i++) { plain.push(await hookCommand(home, `${PYTHON} ~/.codex/ai-activity-codex.py --hook`)); await home.idle(); }
      emit({
        title: "Synchronous hook latency (the time Codex waits: PostToolUse and the others 10 s, SessionEnd 3 s)",
        head: ["hook command", "runs", "latency ms (median / max)", "CPU ms of what the hook waits for (median / max)", "peak RSS MiB"],
        rows: [
          ["README Linux: `setsid -f python3 script >/dev/null 2>&1 </dev/null; echo '{}'`", String(N), mm(setsid.map((h) => h.wall), 1), mm(setsid.map((h) => h.cpu), 1), mm(setsid.map((h) => h.rss), 1, 1024)],
          ["macOS / no setsid: `python3 script --hook` (interpreter start, Popen of the worker, `{}`)", String(N), mm(plain.map((h) => h.wall), 1), mm(plain.map((h) => h.cpu), 1), mm(plain.map((h) => h.rss), 1, 1024)],
        ],
        notes: ["The setsid path measures the shell and setsid only: the detached Python worker starts after the hook returned and is not waited for (its cost is in the next tables). The `--hook` path is the Python process itself, so its time includes the interpreter start. The measure runs against an already imported history, so nothing new is uploaded; the hook does not read the rollouts, so its cost does not depend on their number (checked in the scale table)."],
      });
    }
    emit({
      title: "Process start-up and the runs that do nothing",
      head: HEAD, notes: [NOTE_COLS, "baseline = the Python interpreter and the wrapper with an empty script. 'loser' = a run while another holds `codex-waiter.lock`: it exits at once. 'idle' = nothing new anywhere (one rollout file per line of the state: see the steady-state table for more)."],
      rows: [summarize("baseline (python3, empty script)", baseline), summarize("run that loses the waiter lock", loser), summarize("run with nothing new (5 rollouts)", idle)],
    });
    await stopServer(acc.srv);
  });

  // ----------------------------------------------------------- import
  if (wants("import")) await ready("first import", async () => {
    const rows: string[][] = [];
    const extra: string[][] = [];
    for (const name of q ? ["s100", "m1000", "l10000", "xl50000"] : ["s100", "m1000", "l10000", "xl50000"]) {
      const ds = data[name];
      const runs: Metrics[] = [], stateBytes: number[] = [], stateFiles: number[] = [];
      for (let i = 0; i < reps; i++) {
        const { home, acc } = await freshHome(`import-${name}-${i}`, ds);
        const m = await worker(home);
        runs.push(m);
        const got = stored(acc.srv);
        check(m.exit === 0, `import ${name}: exit 0 (${m.stderr})`);
        check(got.rows === ds.responses, `import ${name}: stored ${got.rows} rows, expected ${ds.responses}`);
        check(got.tokens === ds.tokens, `import ${name}: stored ${got.tokens} tokens, expected ${ds.tokens}`);
        const st = home.state();
        stateBytes.push(st?.bytes ?? 0);
        stateFiles.push(st?.files ?? 0);
        await stopServer(acc.srv);
      }
      rows.push(summarize(`${name} (${ds.responses} responses, ${(ds.bytes / 2 ** 20).toFixed(0)} MiB)`, runs));
      const cpuPer1k = median(runs.map((m) => m.cpu)) / Math.max(ds.responses / 1000, 1e-9);
      extra.push([name, mm(runs.map((m) => m.cpu / Math.max(ds.responses / 1000, 1e-9)), 0), (cpuPer1k / (ds.bytes / 2 ** 20 / (ds.responses / 1000))).toFixed(1),
        mm(stateBytes, 1, 1024), mm(runs.map((m) => m.readBytes), 1, 1048576), mm(runs.map((m) => m.writeBytes), 1, 1024)]);
    }
    emit({ title: "First full-history import (empty state, fresh server and key per run)", head: HEAD, rows,
      notes: [NOTE_COLS, "Each run is the worker (`python3 script`) importing the whole dataset into a new server; the stored rows and token totals are checked against what the generator wrote (a mismatch is printed as CHECK FAILED)."] });
    emit({ title: "First import: cost per unit and progress file", head: ["dataset", "CPU ms per 1,000 responses", "CPU ms per MiB of rollout", "codex.json KiB", "read_bytes from storage MiB", "write_bytes to storage KiB"], rows: extra });
  });

  // ----------------------------------------------------------- steady
  if (wants("steady")) await ready("steady state", async () => {
    const rows: string[][] = [];
    const moveRows: string[][] = [];
    for (const name of ["m1000", "l10000"]) {
      const ds = data[name];
      // Own copy: the runs below append to rollouts and move some.
      const copy = path.join(root, "datasets", `${name}-copy`);
      fs.cpSync(ds.dir, copy, { recursive: true });
      const { home, acc } = await freshHome(`steady-${name}`, null, { codexHome: copy });
      const first = await worker(home);
      check(first.exit === 0 && stored(acc.srv).rows === ds.responses, `steady ${name}: initial import`);
      const nothing: Metrics[] = [], few: Metrics[] = [], moved: Metrics[] = [];
      for (let i = 0; i < reps; i++) nothing.push(await worker(home));
      const files = walk(path.join(copy, "sessions")).sort();
      const target = files[files.length - 1];
      let expectRows = ds.responses;
      for (let i = 0; i < reps; i++) {
        appendResponses(target, 3, `${name}-${i}`);
        expectRows += 3;
        few.push(await worker(home));
        check(stored(acc.srv).rows === expectRows, `steady ${name}: 3 appended responses stored once (${i})`);
      }
      rows.push(summarize(`${name}: no new data (${home.state()?.files} rollouts known)`, nothing));
      rows.push(summarize(`${name}: 3 new responses appended to the newest rollout`, few));
      // Codex archives a finished session by moving the file under archived_sessions:
      // a new path, so no saved offset.
      const st = home.state();
      const per = Math.min(5, Math.floor(files.length / reps)), movable = files.slice(0, reps * per);
      for (let i = 0; i < reps; i++) {
        let bytes = 0;
        for (const f of movable.slice(i * per, i * per + per)) {
          bytes += fs.statSync(f).size;
          fs.renameSync(f, path.join(copy, "archived_sessions", path.basename(f)));
        }
        const m = await worker(home);
        moved.push(m);
        moveRows.push([`${name} run ${i + 1}`, String(per), (bytes / 1024).toFixed(0), (m.rchar / 1024).toFixed(0), String(m.requests), String(m.cpu.toFixed(0)), JSON.stringify(m.statuses)]);
        check(stored(acc.srv).rows === expectRows, `steady ${name}: moved rollouts add no rows`);
      }
      rows.push(summarize(`${name}: ${per} rollouts moved to archived_sessions (new path)`, moved));
      results[`state-${name}`] = { before: st, after: home.state() };
      await stopServer(acc.srv);
    }
    emit({ title: "Steady state (history imported)", head: HEAD, rows, notes: [NOTE_COLS] });
    emit({ title: "Archiving a session (file moved to a path with no saved offset): the whole file is read, parsed and posted again",
      head: ["case", "files moved", "size of moved files KiB", "rchar KiB", "requests", "CPU ms", "statuses"], rows: moveRows,
      notes: ["The server stores nothing twice (rows unchanged, checked), but each moved rollout costs a full read, parse and upload, charged to the replay budget."] });
  });

  // ----------------------------------------------------------- scale
  if (wants("scale")) await ready("scale", async () => {
    const rows: string[][] = [], growth: string[][] = [];
    for (const files of q ? [200, 1000] : [1000, 10000, 50000]) {
      const ds = makeEmptyFiles(root, `empty${files}`, files);
      const { home, acc } = await freshHome(`scale-${files}`, ds);
      const first = await worker(home);
      const st = home.state();
      const idle: Metrics[] = [];
      for (let i = 0; i < reps; i++) idle.push(await worker(home));
      const hooks: HookRun[] = [];
      for (let i = 0; i < 5; i++) { hooks.push(await hookCommand(home, setsidHook())); await home.idle(); }
      rows.push(summarize(`${files} rollouts: first run (nothing to send)`, [first]));
      rows.push(summarize(`${files} rollouts: nothing new`, idle));
      growth.push([String(files), ((st?.bytes ?? 0) / 1024).toFixed(0), ((st?.bytes ?? 0) / files).toFixed(0), String(st?.files), mm(hooks.map((h) => h.wall), 1)]);
      await stopServer(acc.srv);
      fs.rmSync(ds.dir, { recursive: true, force: true });
    }
    emit({ title: "Many rollouts: scanning cost with nothing to send", head: HEAD, rows, notes: [NOTE_COLS, "Header-only rollouts (one line, nothing to upload): the run is the directory scan, a stat per file, and loading and saving the state."] });
    emit({ title: "Progress file growth (codex.json)", head: ["rollouts", "codex.json KiB", "bytes per rollout", "entries", "setsid hook latency ms (median / max)"], rows: growth,
      notes: ["Entries are never removed, even for rollouts that were deleted: the file grows with every rollout ever seen on the device. The hook command's latency does not depend on it."] });
  });

  // ----------------------------------------------------------- big
  if (wants("big")) await ready("big rollout", async () => {
    const ds = data.big1;
    const runs: Metrics[] = [], tails: Metrics[] = [], refused: Metrics[] = [];
    for (let i = 0; i < reps; i++) {
      const { home, acc } = await freshHome(`big-${i}`, ds);
      const m = await worker(home);
      runs.push(m);
      const got = stored(acc.srv);
      check(m.exit === 0 && got.rows === ds.responses && got.tokens === ds.tokens, `big: import stored ${got.rows}/${ds.responses} rows`);
      await stopServer(acc.srv);
    }
    // A long single rollout that grows: copy it once, import, then append.
    const copy = path.join(root, "datasets", "big1-copy");
    fs.cpSync(ds.dir, copy, { recursive: true });
    {
      const { home, acc } = await freshHome("big-tail", null, { codexHome: copy });
      await worker(home);
      const file = walk(path.join(copy, "sessions"))[0];
      for (let i = 0; i < reps; i++) { appendResponses(file, 3, `big-${i}`); tails.push(await worker(home)); }
      check(stored(acc.srv).rows === ds.responses + 3 * reps, "big: tail appends stored once");
      await stopServer(acc.srv);
    }
    // Server refusing: the first run reads and parses the whole rollout before its post fails,
    // the next hooks (before the back-off ends) stop before reading it.
    const waiting: Metrics[] = [];
    {
      const { home, acc } = await freshHome("big-refused", ds);
      bench.proxy.mode.set(home.key, { kind: "status", code: 503 });
      for (let i = 0; i < reps; i++) {
        home.endBackoff();
        refused.push(await worker(home));
        waiting.push(await worker(home));
      }
      await stopServer(acc.srv);
    }
    emit({ title: "One large rollout", head: HEAD, rows: [
      summarize(`import, ${ds.responses} responses, ${(ds.bytes / 2 ** 20).toFixed(0)} MiB in one file`, runs),
      summarize("then 3 responses appended (tail read from the saved offset)", tails),
      summarize("server answering 503: a run that tries to upload", refused),
      summarize("server answering 503: the hook right after it", waiting),
    ], notes: [NOTE_COLS, "A rollout is read in pieces of 8 MiB, but its responses are all held until it is read: peak RSS follows their number."] });
  });

  // ----------------------------------------------------------- many
  if (wants("many")) await ready("many small rollouts", async () => {
    const files = q ? 400 : 800, per = 5, gap = q ? 4 : 10, runsMax = 40;
    const ds = makeDataset(root, "many", { files, responses: files * per, noise: 2000, description: `${files} rollouts of ${per} responses` });
    const homes = await Promise.all(Array.from({ length: Math.min(reps, 3) }, async (_, i) => freshHome(`many-${i}`, ds)));
    // Each home plays a long turn: a hook (so one worker run) every `gap` seconds until everything is stored.
    const out = await Promise.all(homes.map(async ({ home, acc }) => {
      const runs: Metrics[] = [], t0 = Date.now();
      while (stored(acc.srv).rows < ds.responses && runs.length < runsMax) {
        runs.push(await worker(home));
        if (stored(acc.srv).rows < ds.responses) await sleep(gap * 1000);
      }
      check(stored(acc.srv).rows === ds.responses && stored(acc.srv).tokens === ds.tokens, "many: everything stored exactly once in the end");
      const st = home.state();
      await stopServer(acc.srv);
      return { runs, seconds: (Date.now() - t0) / 1000, st };
    }));
    const all = out.flatMap((o) => o.runs);
    emit({ title: `First import of ${files} small rollouts (${ds.responses} responses) under the server's real rate limits, one worker run every ${gap} s`,
      head: ["homes", "worker runs to finish (median / max)", "wall s to finish (median / max)", "runs refused with 429 (median / max)", "CPU ms per run (median / max)", "total CPU ms (median / max)", "requests per run (median / max)", "codex.json KiB"],
      rows: [[String(out.length), mm(out.map((o) => o.runs.length), 0), mm(out.map((o) => o.seconds), 0), mm(out.map((o) => o.runs.filter((m) => m.statuses["429"]).length), 0),
        mm(all.map((m) => m.cpu), 0), mm(out.map((o) => o.runs.reduce((a, m) => a + m.cpu, 0)), 0), mm(all.map((m) => m.requests), 0), mm(out.map((o) => (o.st?.bytes ?? 0)), 1, 1024)]],
      notes: ["Rollouts share requests (up to 400 responses, 100 rollouts and 240 KiB each; collectors before v5 post once per rollout), and the server accepts 300 requests at once then 5 per second per device key and tool. A run that gets a 429 stops (exit 1), a later hook goes on from the files already accepted."] });
    fs.rmSync(ds.dir, { recursive: true, force: true });
  });

  // ----------------------------------------------------------- failures
  if (wants("failures")) await ready("slow / refusing servers", async () => {
    const ds = data.m1000;
    const cases: { label: string; mode: Mode | "refused" }[] = [
      { label: "connection refused", mode: "refused" },
      { label: "503 answers", mode: { kind: "status", code: 503 } },
      { label: "429 with Retry-After: 30", mode: { kind: "status", code: 429, retryAfter: 30 } },
      { label: "server never answers (60 s urllib timeout)", mode: { kind: "hang" } },
      { label: "slow server, 1 s per request", mode: { kind: "delay", ms: 1000 } },
    ];
    const rows: string[][] = [], next: string[][] = [], progress: string[][] = [];
    for (const c of cases) {
      const homes = await Promise.all(Array.from({ length: reps }, async (_, i) => {
        const { home, acc } = await freshHome(`fail-${cases.indexOf(c)}-${i}`, ds);
        if (c.mode === "refused") {
          // A port nobody listens on: the proxy takes it back for the recovery run.
          const dead = net.createServer();
          await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
          const port = (dead.address() as net.AddressInfo).port;
          await new Promise<void>((r) => dead.close(() => r()));
          home.install(`http://127.0.0.1:${port}`, acc.key);
        } else bench.proxy.mode.set(home.key, c.mode);
        return { home, acc };
      }));
      // Separate homes and keys, run together: waiting on a dead server uses no CPU.
      const runs = await Promise.all(homes.map(({ home }) => worker(home)));
      rows.push(summarize(c.label, runs));
      const after = homes.map(({ home }) => home.state()?.files ?? 0);
      // The next hook, with the server still failing.
      next.push(summarize(c.label, await Promise.all(homes.map(({ home }) => worker(home)))));
      // Same state, server back and the back-off over: nothing is lost, the next run sends the backlog.
      const recovered = [];
      for (const { home, acc } of homes) {
        bench.proxy.mode.set(home.key, { kind: "pass" });
        home.endBackoff();
        if (c.mode === "refused") await bench.proxy.listenOn(Number(new URL(home.base).port));
        recovered.push(await worker(home));
        check(stored(acc.srv).rows === ds.responses, `failures (${c.label}): backlog fully sent once the server is back`);
        await stopServer(acc.srv);
      }
      progress.push([c.label, `${median(after)} of ${ds.files}`, mm(recovered.map((m) => m.requests), 0), mm(recovered.map((m) => m.cpu), 0)]);
    }
    emit({ title: `One worker run against a failing server (${ds.name}: ${ds.responses} responses in ${ds.files} rollouts)`, head: HEAD, rows,
      notes: [NOTE_COLS, "A run stops at its first failed post and exits 1 (no retry inside a run). The hang case ends when urllib's 60 s timeout fires; during it the run holds `codex.lock` and sleeps (no CPU)."] });
    emit({ title: "The next hook, right after that run, with the server still failing", head: HEAD, rows: next,
      notes: ["From v5 on, a run stops before reading any rollout while the back-off of an earlier failure lasts (exit 1)."] });
    emit({ title: "Progress after the failure, and the run once the server is back", head: ["case", "rollouts with saved progress (median)", "requests of the recovery run (median / max)", "CPU ms of the recovery run"], rows: progress });
  });

  // ----------------------------------------------------------- limit
  if (wants("limit")) await ready("15 minute limit", async () => {
    const ds = data.m1000;
    const LIMIT = 4;
    const patched = SCRIPT.replace("time_limit(900)", `time_limit(${LIMIT})`);
    check(patched !== SCRIPT, "time limit patch applied");
    const cases: { label: string; mode: Mode }[] = [
      { label: "server never answers", mode: { kind: "hang" } },
      { label: "server answers each request after 1.5 s", mode: { kind: "delay", ms: 1500 } },
    ];
    const rows: string[][] = [];
    for (const c of cases) {
      const homes = await Promise.all(Array.from({ length: reps }, async (_, i) => {
        const { home, acc } = await freshHome(`limit-${cases.indexOf(c)}-${i}`, ds);
        home.install(bench.proxy.url, acc.key, patched);
        bench.proxy.mode.set(home.key, c.mode);
        return { home, acc };
      }));
      const runs = await Promise.all(homes.map(({ home }) => worker(home)));
      const resumed: Metrics[] = [], progress: number[] = [];
      for (const { home, acc } of homes) {
        progress.push(home.state()?.files ?? 0);
        bench.proxy.mode.set(home.key, { kind: "pass" });
        home.install(bench.proxy.url, acc.key); // no limit patch
        home.endBackoff(); // the limit hit during a request, which counts as a failed upload
        resumed.push(await worker(home));
        check(stored(acc.srv).rows === ds.responses, `limit (${c.label}): resumed run completes the import exactly once`);
        await stopServer(acc.srv);
      }
      rows.push([c.label, mm(runs.map((m) => m.wall), 0), [...new Set(runs.map((m) => m.exit))].join(","), mm(runs.map((m) => m.requests), 0),
        mm(progress, 0), mm(resumed.map((m) => m.requests), 0), mm(resumed.map((m) => m.cpu), 0)]);
    }
    emit({ title: `The run time limit (900 s in the script; this table patches a copy to ${LIMIT} s)`,
      head: ["case", "wall ms (median / max)", "exit", "requests before the limit", "rollouts saved before exit", "requests of the next run", "CPU ms of the next run"], rows,
      notes: ["The limit raises TimeoutError in the main thread (SIGALRM): the `finally` blocks save the progress and release `codex.lock`; the next run sends only the rollouts not yet accepted. With the real 900 s limit the behaviour is the same, only later. Note that a hung server is cut at 60 s by the request timeout first, so the limit matters for long but responsive imports."] });
  });

  // ----------------------------------------------------------- concurrent
  if (wants("concurrent")) await ready("concurrent hooks", async () => {
    const ds = data.m1000;
    const N = q ? 20 : 50;
    const rows: string[][] = [], fg: string[][] = [];
    for (const delay of [0, 300]) {
      const copy = path.join(root, "datasets", `burst-${delay}`);
      fs.cpSync(ds.dir, copy, { recursive: true });
      const { home, acc } = await freshHome(`burst-${delay}`, null, { codexHome: copy });
      await worker(home);
      bench.proxy.mode.set(home.key, delay ? { kind: "delay", ms: delay } : { kind: "pass" });
      const label = delay ? `${delay} ms per request` : "server at full speed";
      // A burst of PostToolUse hooks, as a long turn would fire them, with new responses to send.
      const file = walk(path.join(copy, "sessions")).sort().pop() as string;
      appendResponses(file, 5, `burst-${delay}-a`);
      let before = bench.proxy.snapshot(home.key);
      let peak = 0, sampling = true;
      const sampler = (async () => { while (sampling) { peak = Math.max(peak, home.alive()); await sleep(5); } })();
      let t0 = performance.now();
      const hooks = await Promise.all(Array.from({ length: N }, () => hookCommand(home, setsidHook())));
      await home.idle(120_000);
      let total = performance.now() - t0;
      sampling = false;
      await sampler;
      let net = bench.proxy.delta(home.key, before);
      check(stored(acc.srv).rows === ds.responses + 5, `concurrent ${delay}: 5 new responses stored exactly once`);
      rows.push([`${N} hooks at once, ${label}`, mm(hooks.map((h) => h.wall), 1), String(peak), String(net.requests), JSON.stringify(net.statuses), (total / 1000).toFixed(1)]);
      // The same burst with the workers in the foreground, to read each process's own CPU.
      appendResponses(file, 5, `burst-${delay}-b`);
      before = bench.proxy.snapshot(home.key);
      t0 = performance.now();
      const runs = await Promise.all(Array.from({ length: N }, () => worker(home)));
      total = performance.now() - t0;
      net = bench.proxy.delta(home.key, before);
      fg.push([`${N} workers at once, ${label}`, mm(runs.map((m) => m.cpu), 0), runs.reduce((a, m) => a + m.cpu, 0).toFixed(0), mm(runs.map((m) => m.wall), 0),
        String(net.requests), [...new Set(runs.map((m) => m.exit))].join(","), (total / 1000).toFixed(1)]);
      check(stored(acc.srv).rows === ds.responses + 10, `concurrent ${delay}: second burst stored once`);
      await stopServer(acc.srv);
    }
    emit({ title: "Concurrent hooks (PostToolUse bursts) and the one-waiter rule: the README's setsid hook fired N times at once, 5 new responses to send",
      head: ["case", "hook latency ms (median / max)", "peak simultaneous collector processes", "requests to the server", "statuses", "time until every process is gone s"], rows,
      notes: ["Each hook starts a detached Python; 'peak' is sampled from /proc every 5 ms (a process that lives less than that can be missed). Only one run reads and sends; one waits behind it (`codex-waiter.lock`), the others find the waiter lock taken and exit, but each of them is a full interpreter start-up."] });
    emit({ title: "The same burst with the workers in the foreground (per-process cost)",
      head: ["case", "CPU ms per process (median / max)", "total CPU ms of all processes", "wall ms per process (median / max)", "requests to the server", "exit codes", "total s"], rows: fg });
  });

  // ----------------------------------------------------------- waiter
  if (wants("waiter")) await ready("waiting run", async () => {
    const { home, acc } = await freshHome("waiter", data.s100);
    await worker(home);
    const secs = q ? 3 : 10;
    const runs: Metrics[] = [], unblocked: Metrics[] = [];
    for (let i = 0; i < Math.min(reps, 3); i++) unblocked.push(await worker(home));
    for (let i = 0; i < Math.min(reps, 3); i++) {
      const held = await holdLock(home, "codex.lock", secs);
      const t = worker(home);
      await sleep(secs * 1000 - 400);
      held.release();
      runs.push(await t);
    }
    emit({ title: `A run waiting ${secs} s for \`codex.lock\` (polls every 100 ms)`, head: HEAD, rows: [summarize("same run, lock free (nothing new)", unblocked), summarize(`waits about ${secs} s`, runs)],
      notes: [`Extra CPU per waiting second: about ${((median(runs.map((m) => m.cpu)) - median(unblocked.map((m) => m.cpu))) / secs).toFixed(2)} ms. At most one such waiter exists (codex-waiter.lock).`] });
    await stopServer(acc.srv);
  });

  console.log(`\nLoad average at the end (1/5/15 min): ${os.loadavg().map((x) => x.toFixed(2)).join(" / ")}. Total time ${((Date.now() - startedAt) / 60000).toFixed(1)} min.`);
  if (checks.length) console.log(`\n${checks.length} CHECKS FAILED:\n- ${checks.join("\n- ")}`);
  else console.log("\nAll accuracy checks passed (every response stored exactly once with the generated token totals).");
  if (args.json) fs.writeFileSync(args.json, JSON.stringify({ env, tables, results, checks }, null, 1));
  proxy.stop();
  for (const s of [...servers]) await stopServer(s);
  if (!args.keep) fs.rmSync(root, { recursive: true, force: true });
  else console.log(`Kept ${root}`);
  process.exit(checks.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
