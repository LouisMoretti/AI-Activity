// Overhead of the Antigravity collector (collectors/antigravity.py), issue #244.
//
//   node scripts/bench/antigravity.ts                 # every scenario, 5 repeats
//   node scripts/bench/antigravity.ts --quick         # smaller datasets, no slow scenarios
//   node scripts/bench/antigravity.ts --only hook,scan --repeats 7 --out result.md
//   node scripts/bench/antigravity.ts --help
//
// Everything happens under one temporary directory (--dir, default a fresh
// mkdtemp in the OS temp dir): synthetic conversation databases, one throwaway
// HOME per run (the collector's state and locks live in <HOME>/.cache), a
// copy of the collector, a counting proxy and a real throwaway server on a
// temp database. The real home, the real ~/.gemini and the network are never
// touched, and the quota probe (opt-in) only ever runs against a stub `agy`.
//
// Each measured process is started by a small Python harness (below) that
// reads CPU time (user + sys), peak RSS and block I/O from wait4(2) for that
// exact child, and /proc/self/io (bytes read and written through read(2) and
// write(2), page cache included) from inside the child just before it exits.
// Wall-clock time is reported too but is noisy on a shared machine: judge
// CPU time and RSS, and read wall-clock only as a ceiling. Every figure is
// "median / max" over the repeats.
//
//
// Budgets (what a regression must not exceed), set from the measurements of
// issue #244 on an i7-8700 (python3 -c pass = 38 ms of CPU) with some headroom
// for slower machines. Relative ones are in multiples of that interpreter
// start so they carry over:
//   hook (--hook, --post-invocation), the part the app waits for:
//     CPU and wall <= 2.5 x interpreter start (measured 2.1x: 80 ms), peak RSS
//     <= 25 MB (15), no SQLite open, no request, independent of the number
//     of databases
//   steady state pass (nothing changed): no SQLite open, <= 8 KB read per
//     database, <= 0.5 ms CPU per database on top of the 3.5 x start of a
//     worker (measured 0.38 ms), state not rewritten
//   one changed database: <= 0.03 ms CPU per unchanged generation in it (only
//     new and rewritten rows are parsed, issue #347); the checkpoint takes
//     about 27 bytes per response
//   reading databases: <= 0.6 ms CPU per generation (0.2 legacy layout, 0.35
//     "cli" layout), <= 3 ms CPU per upload request, peak RSS <= 100 MB for a
//     10,000-generation conversation (measured 51 MB)
//   hook bursts: one pass at a time, at most one waiting worker, every worker
//     exits, locks free
//   unavailable server: <= 1 request per run, <= 2 x worker CPU, exit 1,
//     only the back-off saved without progress; no request and no database
//     read during the back-off, whatever the failure (30 s to 15 min)
//   stuck server: a run ends within the 30 s socket timeout, or 60 s with a
//     server that answers one byte every few seconds (issue #349)
//   busy databases: <= 5 s of waiting per pass, however many are locked
//   quota probe: <= 150 ms of CPU more than the same run without it, at most
//     one probe a minute (five after a failure), never holds the collection lock
//
// Linux only (/proc, wait4). Windows and macOS are not measured here.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
// @ts-ignore: the test harness is plain JavaScript (no declaration file)
import { startServer, req, newDevice } from "../../test/helpers.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKER_WAIT_S = 2; // hook_worker(): pause after taking the collection lock

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
// --collector FILE measures another copy of the script (e.g. the version before a change).
const COLLECTOR = path.resolve(option("--collector") ?? path.join(ROOT, "collectors", "antigravity.py"));
if (flag("--help") || flag("-h")) {
  console.log(`usage: node scripts/bench/antigravity.ts [--quick] [--slow-only] [--repeats N] [--only a,b] [--dir D] [--out FILE] [--collector FILE] [--keep]
scenarios: ${"floor, hook, worker, scan, e2e, drain, burst, faults, busy, quota"}
  --quick      skip the 100,000-row datasets and the scenarios that wait for 30 s timeouts
  --repeats N  repeats per case (default 5)
  --only LIST  comma-separated scenarios
  --out FILE   also write the markdown report there
  --collector F  measure that copy of antigravity.py instead of collectors/antigravity.py
  --dir D      work directory (default: a new temp dir); what the script puts there is removed at the end unless --keep`);
  process.exit(0);
}
const QUICK = flag("--quick");
const REPEATS = Number(option("--repeats") ?? 5);
const ONLY = option("--only")?.split(",");
const want = (name: string) => !ONLY || ONLY.includes(name);
const WORK = option("--dir") ?? fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-bench-"));
// The script only ever deletes what it made: these subdirectories, and WORK itself when it created it.
const OWNED = ["data", "homes", "tmp", "bin"];
fs.mkdirSync(WORK, { recursive: true });
for (const d of OWNED) fs.rmSync(path.join(WORK, d), { recursive: true, force: true });
const PYTHON = spawnSync(process.env.PYTHON || "python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
if (!PYTHON) throw new Error("python3 not found");
if (process.platform !== "linux") throw new Error("this benchmark reads /proc and uses wait4(2): Linux only");

// ---------------------------------------------------------------- output ----
const report: string[] = [];
const out = (line = "") => { report.push(line); console.log(line); };
const num = (x: number, digits = 0) => x.toFixed(digits);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const max = (xs: number[]) => Math.max(...xs);
const mm = (xs: number[], digits = 0) => `${num(median(xs), digits)} / ${num(max(xs), digits)}`;
const table = (head: string[], rows: string[][]) => {
  out(`| ${head.join(" | ")} |`);
  out(`|${head.map((_, i) => (i ? " ---: |" : " --- |")).join("")}`);
  for (const r of rows) out(`| ${r.join(" | ")} |`);
  out();
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --------------------------------------------------------------- harness ----
// Runs one command as a child, reports wait4's rusage for it and the child's
// own /proc/self/io. The child is `python -c WRAP <script> args…`, which
// executes the collector in-process (so __file__, argv and exit codes are
// the real ones, and nothing but os/sys is imported on its behalf) and dumps
// /proc/self/io when it ends.
const HARNESS = String.raw`
import json, os, signal, subprocess, sys, tempfile, threading, time
spec = json.load(open(sys.argv[1]))
WRAP = """
import os, sys
script = sys.argv[1]
sys.argv = sys.argv[1:]
io_file = os.environ.pop("BENCH_IO_FILE")
try:
    with open(script, "rb") as f:
        code = compile(f.read(), script, "exec")
    exec(code, {"__name__": "__main__", "__file__": script, "__builtins__": __builtins__})
finally:
    with open("/proc/self/io") as f, open(io_file, "w") as out:
        out.write(f.read())
"""
d = tempfile.mkdtemp(prefix="h-", dir=spec["tmp"])
env = dict(spec["env"]); env["BENCH_IO_FILE"] = os.path.join(d, "io.json")
with open(os.path.join(d, "in"), "w") as f:
    f.write(spec["stdin"])
stdin = open(os.path.join(d, "in"), "rb")
stdout = open(os.path.join(d, "out"), "wb")
stderr = open(os.path.join(d, "err"), "wb")
t0 = time.perf_counter()
p = subprocess.Popen([spec["python"], "-c", WRAP, spec["script"], *spec["args"]], env=env, stdin=stdin,
                     stdout=stdout, stderr=stderr, cwd=spec.get("cwd"), start_new_session=True)
timed_out = []
def stop():
    timed_out.append(1)
    try: os.killpg(p.pid, signal.SIGKILL)
    except ProcessLookupError: pass
timer = threading.Timer(spec["timeout"], stop); timer.start()
_, status, ru = os.wait4(p.pid, 0)
wall = time.perf_counter() - t0
timer.cancel()
io = {}
try:
    for line in open(env["BENCH_IO_FILE"]):
        k, v = line.split(": "); io[k] = int(v)
except Exception: pass
def tail(name):
    with open(os.path.join(d, name), "rb") as f: return f.read(4000).decode("utf-8", "replace")
print(json.dumps({"wall": wall, "user": ru.ru_utime, "sys": ru.ru_stime, "maxrss_kb": ru.ru_maxrss,
    "inblock": ru.ru_inblock, "oublock": ru.ru_oublock, "rc": os.waitstatus_to_exitcode(status),
    "timed_out": bool(timed_out), "io": io, "stdout": tail("out"), "stderr": tail("err")}))
`;
fs.writeFileSync(path.join(WORK, "harness.py"), HARNESS);
fs.mkdirSync(path.join(WORK, "tmp"), { recursive: true });

interface Run {
  wall: number; cpu: number; rss: number; rchar: number; wchar: number; blocks: number; rc: number; timedOut: boolean;
  requests: number; sentBytes: number; stdout: string; stderr: string;
}
let specSeq = 0;
async function measure(script: string, scriptArgs: string[], env: Record<string, string>,
  { stdin = "", timeout = 300, cwd }: { stdin?: string; timeout?: number; cwd?: string } = {}): Promise<Run> {
  const specFile = path.join(WORK, `spec-${++specSeq}.json`);
  fs.writeFileSync(specFile, JSON.stringify({ python: PYTHON, script, args: scriptArgs, env, stdin, timeout, cwd, tmp: path.join(WORK, "tmp") }));
  proxy.reset();
  const raw = await new Promise<string>((resolve, reject) => {
    const p = spawn(PYTHON, [path.join(WORK, "harness.py"), specFile], { stdio: ["ignore", "pipe", "inherit"] });
    let text = "";
    p.stdout.on("data", (c) => (text += c));
    p.on("error", reject);
    p.on("close", () => resolve(text));
  });
  fs.rmSync(specFile, { force: true });
  const r = JSON.parse(raw);
  return {
    wall: r.wall * 1000, cpu: (r.user + r.sys) * 1000, rss: r.maxrss_kb / 1024, rchar: r.io.rchar ?? 0, wchar: r.io.wchar ?? 0,
    blocks: r.inblock + r.oublock, rc: r.rc, timedOut: r.timed_out, requests: proxy.requests, sentBytes: proxy.bytes,
    stdout: r.stdout, stderr: r.stderr,
  };
}

// ----------------------------------------------------- counting server ------
// Stands between the collector and the real server: counts requests and bytes
// and can answer like a healthy, slow, refusing or stuck server.
type Mode = { kind: "ack" } | { kind: "real" } | { kind: "delay"; ms: number } | { kind: "status"; code: number; retryAfter?: string }
  | { kind: "hang" } | { kind: "trickle"; everyMs: number };
const proxy = {
  mode: { kind: "ack" } as Mode, realBase: "", requests: 0, bytes: 0, statuses: new Map<number, number>(),
  server: http.createServer(),
  base: "",
  reset() { this.requests = 0; this.bytes = 0; this.statuses.clear(); },
  async start() {
    this.server.on("request", async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const c of request) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      if (!request.url?.startsWith("/api/ingest/")) { response.writeHead(404).end(); return; }
      this.requests++; this.bytes += body.length;
      const mode = this.mode;
      const send = (status: number, json: unknown, headers: Record<string, string> = {}) => {
        this.statuses.set(status, (this.statuses.get(status) ?? 0) + 1);
        response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(json));
      };
      const ack = () => {
        let n = 0;
        try { n = JSON.parse(body.toString()).messages?.length ?? 0; } catch { /* not JSON */ }
        send(200, { ok: true, messages: n });
      };
      switch (mode.kind) {
        case "ack": return ack();
        case "delay": await sleep(mode.ms); return ack();
        case "status": return send(mode.code, { error: "bench" }, mode.retryAfter ? { "retry-after": mode.retryAfter } : {});
        case "hang": return; // never answers; the socket is closed when the client gives up
        case "trickle": {
          response.writeHead(200, { "content-type": "application/json", "content-length": "1000000" });
          const timer = setInterval(() => response.write(" "), mode.everyMs);
          response.on("close", () => clearInterval(timer));
          return;
        }
        case "real": {
          const r = await fetch(this.realBase + request.url, { method: "POST", body, headers: {
            authorization: request.headers.authorization ?? "", "content-type": "application/json" } });
          const text = await r.text();
          this.statuses.set(r.status, (this.statuses.get(r.status) ?? 0) + 1);
          response.writeHead(r.status, { "content-type": "application/json", ...(r.headers.get("retry-after") ? { "retry-after": r.headers.get("retry-after")! } : {}) }).end(text);
        }
      }
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}`;
  },
};
const freePort = () => new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});

// ------------------------------------------------------ synthetic data ------
// The undocumented protobuf layout of CLI 1.2.12+ (and the legacy one), as
// test/antigravity-collector.test.js builds it.
const varint = (n: number) => {
  const o: number[] = [];
  do { o.push((n & 127) | (n >= 128 ? 128 : 0)); n = Math.floor(n / 128); } while (n);
  return Buffer.from(o);
};
const integer = (key: number, n: number) => Buffer.concat([varint(key * 8), varint(n)]);
const bytes = (key: number, v: Buffer | string) => {
  const b = Buffer.isBuffer(v) ? v : Buffer.from(v);
  return Buffer.concat([varint(key * 8 + 2), varint(b.length), b]);
};
const kv20 = (k: string, v: string) => bytes(20, Buffer.concat([bytes(1, k), bytes(2, v)]));
const PAD = Buffer.alloc(220, 0x61); // stand-in for the fields the collector ignores (real rows are larger)

interface Dataset { name: string; gemini: string; dbs: number; rows: number; layout: string; bytes: number; tokens: number; files: string[] }
const datasets = new Map<string, Dataset>();
const APPS = ["antigravity", "antigravity-cli", "antigravity-ide"];
const NOW = Math.floor(Date.now() / 1000);

/**
 * `dbs` conversation databases of `rows` generations each, spread over the
 * three roots. layout "cli" (CLI 1.2.12+): no timestamp of its own, dated by
 * the steps table (3 steps per generation, as real conversations hold more
 * steps than model calls); "legacy": dated in the row itself.
 */
function dataset(name: string, dbs: number, rows: number, layout: "cli" | "legacy" = "cli", wal = false): Dataset {
  const existing = datasets.get(name);
  if (existing) return existing;
  const gemini = path.join(WORK, "data", name, ".gemini");
  let tokens = 0;
  const files: string[] = [];
  for (let i = 0; i < dbs; i++) {
    const dir = path.join(gemini, APPS[i % 3], "conversations");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `c${i}.db`);
    files.push(file);
    const db = new Database(file);
    db.pragma(`journal_mode = ${wal ? "WAL" : "DELETE"}`);
    db.pragma("synchronous = OFF");
    db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)");
    const gen = db.prepare("INSERT INTO gen_metadata VALUES (?, ?)");
    const step = db.prepare("INSERT INTO steps VALUES (?, ?)");
    db.transaction(() => {
      for (let j = 0; j < rows; j++) {
        const id = `r${i}x${j}`, stepId = `s${i}x${j}`, when = NOW - 7 * 86400 + (i * 7919 + j * 61) % (6 * 86400);
        const input = 100 + (j % 50), cached = 400 + (j % 7), output = 20 + (j % 30), thinking = j % 5 ? 0 : 15;
        if (layout === "cli") {
          const usage = Buffer.concat([integer(1, 1036), integer(2, input), integer(3, output + thinking), integer(10, output),
            integer(5, cached), ...(thinking ? [integer(9, thinking)] : []), bytes(7, id)]);
          const chat = Buffer.concat([bytes(4, usage), bytes(19, "gemini-3-pro"), kv20("trajectory_id", `traj${i}`), kv20("request_id", `traj${i}-${j}`)]);
          gen.run(j + 1, Buffer.concat([bytes(1, chat), bytes(4, stepId), bytes(50, PAD)]));
          step.run(3 * j + 1, Buffer.concat([bytes(1, integer(1, when)), bytes(12, stepId), bytes(9, bytes(7, id)), bytes(50, PAD)]));
          for (const k of [2, 3]) step.run(3 * j + k, Buffer.concat([bytes(1, integer(1, when)), bytes(12, `o${i}x${j}x${k}`), bytes(9, bytes(7, "x")), bytes(50, PAD)]));
          tokens += input + cached + output + thinking;
        } else {
          const usage = Buffer.concat([integer(1, 10), integer(2, input), integer(5, cached), integer(9, output), integer(10, thinking),
            bytes(11, id), bytes(7, `bot${i}x${j}`)]);
          const chat = Buffer.concat([bytes(4, usage), bytes(19, "gemini-3-pro"), bytes(9, bytes(4, integer(1, when)))]);
          gen.run(j + 1, Buffer.concat([bytes(1, chat), bytes(4, stepId), bytes(50, PAD)]));
          tokens += 10 + input + cached + output + thinking;
        }
      }
    })();
    db.close();
  }
  const size = files.reduce((n, f) => n + fs.statSync(f).size, 0);
  const d = { name, gemini, dbs, rows, layout, bytes: size, tokens, files };
  datasets.set(name, d);
  return d;
}
const cloneDataset = (src: Dataset, name: string): Dataset => {
  const gemini = path.join(WORK, "data", name, ".gemini");
  fs.cpSync(src.gemini, gemini, { recursive: true });
  return { ...src, name, gemini, files: src.files.map((f) => f.replace(src.gemini, gemini)) };
};
/** Appends one generation to a database of the "cli" layout (a new response, so it is pending). */
function appendRow(file: string, n: number) {
  const db = new Database(file);
  const idx = (db.prepare("SELECT max(idx) AS m FROM gen_metadata").get() as { m: number }).m + 1;
  const id = `new${n}x${idx}`, stepId = `ns${n}x${idx}`;
  const usage = Buffer.concat([integer(1, 1036), integer(2, 111), integer(3, 30), integer(10, 30), integer(5, 500), bytes(7, id)]);
  const chat = Buffer.concat([bytes(4, usage), bytes(19, "gemini-3-pro"), kv20("trajectory_id", "t"), kv20("request_id", `t-${idx}`)]);
  db.prepare("INSERT INTO gen_metadata VALUES (?, ?)").run(idx, Buffer.concat([bytes(1, chat), bytes(4, stepId), bytes(50, PAD)]));
  db.prepare("INSERT INTO steps VALUES ((SELECT max(idx) + 1 FROM steps), ?)").run(
    Buffer.concat([bytes(1, integer(1, NOW - 60)), bytes(12, stepId), bytes(9, bytes(7, id))]));
  db.close();
}

// ------------------------------------------------------------- homes --------
interface Home { dir: string; script: string; env: Record<string, string>; state: string; cache: string }
let homeSeq = 0;
function makeHome(label: string, d: Dataset | null, url: () => string, extraEnv: Record<string, string> = {}): Home {
  const dir = path.join(WORK, "homes", `${label}-${++homeSeq}`);
  fs.mkdirSync(path.join(dir, "tmp"), { recursive: true });
  const script = path.join(dir, "ai-activity-antigravity.py");
  fs.copyFileSync(COLLECTOR, script);
  const gemini = d?.gemini ?? path.join(dir, ".gemini");
  fs.mkdirSync(gemini, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin", HOME: dir, USERPROFILE: dir, TMPDIR: path.join(dir, "tmp"), LANG: "C.UTF-8",
    GEMINI_CLI_HOME: gemini, AI_ACTIVITY_URL: url(), AI_ACTIVITY_KEY: "ak_bench_key", ...extraEnv,
  };
  const cache = path.join(dir, ".cache", "ai-activity");
  return { dir, script, env, cache, state: path.join(cache, "antigravity.json") };
}
const run = (h: Home, scriptArgs: string[] = [], opts: Parameters<typeof measure>[3] = {}) => measure(h.script, scriptArgs, h.env, opts);
const stateSize = (h: Home) => (fs.existsSync(h.state) ? fs.statSync(h.state).size : 0);

/** Processes whose command line contains `marker`: pid, RSS (MB), CPU seconds, the args. */
function procs(marker: string) {
  const found: { pid: number; rss: number; cpu: number; args: string }[] = [];
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (!cmd.includes(marker)) continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const rss = Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
      found.push({ pid: Number(pid), rss, cpu: (Number(f[11]) + Number(f[12])) / 100, args: cmd.split("\0").slice(1).join(" ") });
    } catch { /* gone */ }
  }
  return found;
}
async function drain(marker: string, ms = 120000) {
  const end = Date.now() + ms;
  while (procs(marker).length && Date.now() < end) await sleep(50);
  return procs(marker).length === 0;
}
const isLocked = (file: string) => {
  if (!fs.existsSync(file)) return false;
  const ino = String(fs.statSync(file).ino);
  return fs.readFileSync("/proc/locks", "utf8").split("\n").some((l) => /FLOCK\s+\S+\s+WRITE/.test(l) && l.split(/\s+/)[5]?.split(":")[2] === ino);
};

// ---------------------------------------------------------------- stats -----
const col = (runs: Run[], f: (r: Run) => number) => runs.map(f);
const rows: Record<string, (runs: Run[]) => string> = {
  wall: (r) => mm(col(r, (x) => x.wall)),
  cpu: (r) => mm(col(r, (x) => x.cpu)),
  rss: (r) => mm(col(r, (x) => x.rss), 1),
  read: (r) => mm(col(r, (x) => x.rchar / 1048576), 2),
  write: (r) => mm(col(r, (x) => x.wchar / 1024), 1),
  req: (r) => mm(col(r, (x) => x.requests)),
  sent: (r) => mm(col(r, (x) => x.sentBytes / 1024), 0),
  rc: (r) => [...new Set(r.map((x) => x.rc))].join(","),
};
const HEAD = ["case", "n", "wall ms", "CPU ms (user+sys)", "peak RSS MB", "read MB", "written KB", "requests", "sent KB", "exit"];
const line = (label: string, runs: Run[]) => [label, String(runs.length), ...["wall", "cpu", "rss", "read", "write", "req", "sent", "rc"].map((k) => rows[k](runs))];
const repeat = async (n: number, f: (i: number) => Promise<Run>) => { const r: Run[] = []; for (let i = 0; i < n; i++) r.push(await f(i)); return r; };

// ================================================================ main ======
let realServer: { base: string; stop: () => Promise<void>; kill: () => Promise<number | null> } | null = null;
let realKey = "";
let realCookieAccount = "admin";
async function real() {
  if (!realServer) {
    realServer = await startServer();
    realKey = (await newDevice(realServer!.base)).key;
    proxy.realBase = realServer!.base;
  }
  return realServer!;
}
const summary = async () => (await req(realServer!.base, "GET", `/api/u/${realCookieAccount}/summary?tool=antigravity`)).json.total;

async function main() {
  await proxy.start();
  const url = () => proxy.base;
  const ds = {
    s: () => dataset("d10x100", 10, 100),
    m: () => dataset("d100x100", 100, 100),
    wide: () => dataset("d1000x10", 1000, 10),
    big: () => dataset("d10x10000", 10, 10000),
    bigwide: () => dataset("d1000x100", 1000, 100),
    legacy: () => dataset("d100x100-legacy", 100, 100, "legacy"),
    wal: () => dataset("d20x100-wal", 20, 100, "cli", true),
  };

  out("# Antigravity collector overhead (issue #244)");
  out();
  out("## Environment");
  out();
  const cpu = fs.readFileSync("/proc/cpuinfo", "utf8").match(/model name\s*:\s*(.*)/)?.[1];
  const sqliteV = spawnSync(PYTHON, ["-c", "import sqlite3,sys;print(sys.version.split()[0], sqlite3.sqlite_version)"], { encoding: "utf8" }).stdout.trim();
  const version = /^VERSION = (\d+)/m.exec(fs.readFileSync(COLLECTOR, "utf8"))?.[1];
  const git = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  const fsType = spawnSync("df", ["-T", WORK], { encoding: "utf8" }).stdout.split("\n")[1]?.split(/\s+/)[1];
  out(`- ${cpu}, ${os.cpus().length} logical CPUs, ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB RAM, ${os.type()} ${os.release()}, work dir on ${fsType}`);
  out(`- Python ${sqliteV.split(" ")[0]} (SQLite ${sqliteV.split(" ")[1]}), Node ${process.version}, collector VERSION ${version}, commit ${git}`);
  out(`- load average at start: ${os.loadavg().map((x) => x.toFixed(2)).join(" ")} (other jobs share this machine: CPU time and RSS are the stable figures)`);
  out(`- repeats per case: ${REPEATS}${QUICK ? " (--quick: no 100,000-row datasets, no 30 s timeout scenarios)" : ""}; each cell is median / max`);
  out("- Linux only. Windows and macOS are not measured.");
  out();

  // ------------------------------------------------------------- floor -----
  if (want("floor")) {
    out("## Interpreter floor");
    out();
    out("What the collector's own work is measured against: an empty script, and the collector's imports.");
    out();
    const empty = path.join(WORK, "empty.py");
    fs.writeFileSync(empty, "pass\n");
    const imports = path.join(WORK, "imports.py");
    const head = fs.readFileSync(COLLECTOR, "utf8").split("\n").filter((l) => /^(import|from) /.test(l)).join("\n");
    fs.writeFileSync(imports, head + "\n");
    const h = makeHome("floor", null, url);
    const r1 = await repeat(Math.max(REPEATS, 10), () => measure(empty, [], h.env));
    const r2 = await repeat(Math.max(REPEATS, 10), () => measure(imports, [], h.env));
    table(HEAD, [line("python3 -c pass (harness included)", r1), line("the collector's top-level imports only", r2)]);
    fs.rmSync(h.dir, { recursive: true, force: true });
  }

  // -------------------------------------------------------------- hook -----
  if (want("hook")) {
    out("## Synchronous hook latency (what Antigravity waits for)");
    out();
    out("`--post-invocation` and `--hook` read stdin, start the detached worker and print the answer. The empty home has no conversation databases, the large one 1,000 already imported (the hook never opens them). One hook every 300 ms: earlier workers are still in their 2 s pause when the next hook starts, as in a busy session.");
    out();
    const cases: [string, Dataset | null, string][] = [
      ["--post-invocation, empty home", null, "--post-invocation"], ["--hook, empty home", null, "--hook"],
      ["--post-invocation, 1,000 databases", ds.wide(), "--post-invocation"], ["--hook, 1,000 databases", ds.wide(), "--hook"],
    ];
    const rowsOut: string[][] = [];
    for (const [label, d, flagName] of cases) {
      const h = makeHome("hook", d, url);
      if (d) await run(h); // state already saved, as after the first turn: workers then only check stamps
      const runs = await repeat(Math.max(REPEATS, 15), async () => {
        const r = await run(h, [flagName], { stdin: '{"transcriptPath":"x","conversationId":"c0"}' });
        await sleep(300);
        return r;
      });
      rowsOut.push(line(label, runs));
      const gone = await drain(h.dir);
      if (!gone) out(`WARNING: workers of ${label} did not exit`);
    }
    // The worker launch alone: same hook with the launch switched off by the quota-probe marker.
    {
      const h = makeHome("hook-nolaunch", null, url, { AI_ACTIVITY_ANTIGRAVITY_QUOTA_PROBE: "1" });
      rowsOut.push(line("--hook without the worker launch (probe marker)", await repeat(Math.max(REPEATS, 15), () => run(h, ["--hook"], { stdin: "{}" }))));
    }
    table(HEAD, rowsOut);
  }

  // ------------------------------------------------------------ worker -----
  if (want("worker")) {
    out("## Detached worker (`--hook-worker`)");
    out();
    out(`The worker takes the waiter lock, then the collection lock, then pauses ${WORKER_WAIT_S} s for the app to persist its metadata, then runs one pass. Wall-clock below includes that pause; the CPU column does not (it sleeps).`);
    out();
    const rowsOut: string[][] = [];
    {
      const h = makeHome("worker-empty", null, url);
      rowsOut.push(line("empty home (no databases)", await repeat(REPEATS, () => run(h, ["--hook-worker"]))));
    }
    {
      const d = ds.wide();
      const h = makeHome("worker-steady", d, url);
      await run(h);
      rowsOut.push(line("1,000 unchanged databases (steady state)", await repeat(REPEATS, () => run(h, ["--hook-worker"]))));
    }
    {
      const d = ds.m();
      rowsOut.push(line("first import, 100 databases × 100 rows (10,000 rows)", await repeat(REPEATS, () =>
        run(makeHome("worker-first", d, url), ["--hook-worker"]))));
    }
    {
      // A worker that finds the waiter lock taken exits at once: the price of every extra hook.
      const h = makeHome("worker-denied", null, url);
      fs.mkdirSync(h.cache, { recursive: true });
      const holder = spawn(PYTHON, ["-c", `import fcntl,sys,time\nf=open(sys.argv[1],'a+b')\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('ready',flush=True)\ntime.sleep(600)`, path.join(h.cache, "antigravity-waiter.lock")], { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise((r) => holder.stdout.once("data", r));
      rowsOut.push(line("worker refused by the waiter lock (exits at once)", await repeat(Math.max(REPEATS, 15), () => run(h, ["--hook-worker"]))));
      holder.kill();
    }
    table(HEAD, rowsOut);
  }

  // -------------------------------------------------------------- scan -----
  if (want("scan")) {
    out("## Scanning conversation databases: first import, steady state, one changed database");
    out();
    out("A foreground pass (`collect()`, no flags) against the ack-everything stub. \"first import\" starts from an empty state each time; \"steady\" repeats the pass on the state the first import left (nothing changed: the databases must not be read); \"one changed\" appends one generation to one database before each pass.");
    out();
    const list: [string, () => Dataset][] = [
      ["10 DBs × 100 rows", ds.s], ["100 DBs × 100 rows", ds.m], ["1,000 DBs × 10 rows", ds.wide], ["100 DBs × 100 rows, legacy layout", ds.legacy],
      ["10 DBs × 10,000 rows", ds.big], ["1,000 DBs × 100 rows", ds.bigwide],
    ];
    const sizes: string[][] = [];
    const first: string[][] = [], steady: string[][] = [], changed: string[][] = [];
    for (const [label, make] of list) {
      if (QUICK && /10,000 rows|1,000 DBs × 100/.test(label)) continue;
      const d = make();
      const n = d.rows * d.dbs >= 100000 ? Math.min(REPEATS, 5) : REPEATS;
      const firstRuns = await repeat(n, () => run(makeHome("scan-first", d, url)));
      first.push(line(label, firstRuns));
      const h = makeHome("scan-steady", d, url);
      await run(h);
      const size = stateSize(h);
      steady.push(line(label, await repeat(Math.max(n, 5), () => run(h))));
      const copy = cloneDataset(d, `${d.name}-mut`);
      const hm = makeHome("scan-changed", copy, url);
      await run(hm);
      let k = 0;
      changed.push(line(label, await repeat(Math.max(n, 5), async () => { appendRow(copy.files[(k * 37) % copy.files.length], ++k); return run(hm); })));
      fs.rmSync(path.join(WORK, "data", copy.name), { recursive: true, force: true });
      datasets.delete(copy.name);
      sizes.push([label, String(d.dbs * d.rows), `${(d.bytes / 2 ** 20).toFixed(1)}`, `${(size / 1024).toFixed(0)}`, `${(firstRuns[0].sentBytes / 2 ** 20).toFixed(1)}`, String(firstRuns[0].requests)]);
    }
    out("Dataset sizes (rows are generations; each also has 3 steps rows in the \"cli\" layout; the state is the checkpoint file after the first import):");
    out();
    table(["dataset", "generation rows", "databases on disk MB", "state file KB", "uploaded MB", "requests"], sizes);
    out("First import (empty state):");
    out();
    table(HEAD, first);
    out("Steady state (state unchanged, no database changed):");
    out();
    table(HEAD, steady);
    out("One database changed (one new generation):");
    out();
    table(HEAD, changed);
  }

  // --------------------------------------------------------------- e2e -----
  if (want("e2e")) {
    out("## End to end against the real server (accuracy and dedup)");
    out();
    const srv = await real();
    proxy.mode = { kind: "real" };
    const d = ds.m();
    const h = makeHome("e2e", d, url, { AI_ACTIVITY_KEY: realKey });
    const r1 = await run(h);
    const t1 = await summary();
    const r2 = await run(h);
    fs.rmSync(h.state);
    const r3 = await run(h);
    const t3 = await summary();
    table(["step", "wall ms", "CPU ms", "requests", "sent KB", "exit", "server events", "server tokens"], [
      ["first import", num(r1.wall), num(r1.cpu), String(r1.requests), num(r1.sentBytes / 1024), String(r1.rc), String(t1.events), String(t1.tokens)],
      ["second run (state kept)", num(r2.wall), num(r2.cpu), String(r2.requests), num(r2.sentBytes / 1024), String(r2.rc), "", ""],
      ["state deleted, history resent", num(r3.wall), num(r3.cpu), String(r3.requests), num(r3.sentBytes / 1024), String(r3.rc), String(t3.events), String(t3.tokens)],
    ]);
    out(`Expected from the synthetic data: ${d.dbs * d.rows} events, ${d.tokens} tokens, ${d.dbs} sessions (server: ${t3.events} events, ${t3.tokens} tokens, ${t3.sessions} sessions). ${t3.events === d.dbs * d.rows && t3.tokens === d.tokens && t3.sessions === d.dbs ? "Match: no loss, no duplicates." : "MISMATCH"}`);
    out();
    proxy.mode = { kind: "ack" };
    void srv;
  }

  // ------------------------------------------------------------- drain -----
  if (want("drain") && !QUICK) {
    out("## First import of a large history through the server's rate limits");
    out();
    out("1,000 databases × 100 rows: the collector fills shared requests (up to 1,000 rows and 200 KB; one request per database, at most 200 rows, before v7), and the server allows 300 requests per device key and tool in a burst, refilling 5 per second (§5). Runs are repeated, 1.2 s apart, until one exits 0 or 150 runs have been made (a hook per turn would do the same).");
    out();
    await real();
    proxy.mode = { kind: "real" };
    const d = ds.bigwide();
    const h = makeHome("drain", d, url, { AI_ACTIVITY_KEY: realKey });
    const runs: Run[] = [];
    const accepted: number[] = [];
    const LIMIT = 150;
    do {
      runs.push(await run(h));
      accepted.push(((await summary()) as { events: number }).events);
      if (runs.at(-1)!.rc !== 0) await sleep(1200);
    } while (runs.at(-1)!.rc !== 0 && runs.length < LIMIT);
    const t = await summary();
    const shown = [0, 1, 2, runs.length - 1].filter((v, i, a) => v < runs.length && a.indexOf(v) === i);
    table(["run", "wall ms", "CPU ms", "peak RSS MB", "requests", "events stored so far", "exit"],
      shown.map((i) => [String(i + 1), num(runs[i].wall), num(runs[i].cpu), num(runs[i].rss, 1), String(runs[i].requests), String(accepted[i]), String(runs[i].rc)]));
    const later = runs.slice(1, -1);
    out(`${runs.length} runs (${runs.at(-1)!.rc === 0 ? "the last one exits 0" : `stopped at ${LIMIT} runs`}), ${num(runs.reduce((n, r) => n + r.wall, 0) / 1000, 1)} s wall, ${num(runs.reduce((n, r) => n + r.cpu, 0) / 1000, 1)} s CPU in total; the runs after the first took ${later.length ? mm(later.map((r) => r.cpu)) : "-"} ms CPU (median / max) and sent ${later.length ? mm(later.map((r) => r.requests)) : "-"} requests. Server holds ${t.events} of ${d.dbs * d.rows} events (${t.tokens} of ${d.tokens} tokens).`);
    out();
    proxy.mode = { kind: "ack" };
  }

  // ------------------------------------------------------------- burst -----
  if (want("burst")) {
    out("## Burst of hooks (one active worker, one waiting)");
    out();
    const d = ds.m();
    const hooks = QUICK ? 50 : 100;
    out(`${hooks} \`--hook\` invocations, one every 20 ms, during a first import of ${d.dbs * d.rows} rows through a stub that takes 1.5 s per request (about 10 requests of up to 200 KB; before v7 one per database: ${d.dbs}). A sampler lists the processes running this home's collector every 20 ms.`);
    out();
    const rowsOut: string[][] = [];
    for (let rep = 0; rep < Math.min(REPEATS, 5); rep++) {
      proxy.mode = { kind: "delay", ms: 1500 };
      const h = makeHome("burst", d, url);
      proxy.reset();
      let peak = 0, peakRss = 0, longLived = 0;
      const seen = new Map<number, { first: number; last: number; cpu: number; args: string }>();
      const sampler = setInterval(() => {
        const now = Date.now(), live = procs(h.dir);
        peak = Math.max(peak, live.length);
        peakRss = Math.max(peakRss, live.reduce((n, p) => n + p.rss, 0));
        for (const p of live) seen.set(p.pid, { first: seen.get(p.pid)?.first ?? now, last: now, cpu: p.cpu, args: p.args });
      }, 20);
      const t0 = Date.now();
      const latencies: number[] = [];
      const hookRuns: Promise<void>[] = [];
      for (let i = 0; i < hooks; i++) {
        const start = performance.now();
        hookRuns.push(new Promise<void>((resolve) => {
          const p = spawn(PYTHON, [h.script, "--hook"], { env: h.env, stdio: ["pipe", "ignore", "ignore"] });
          p.stdin.end("{}");
          p.on("close", () => { latencies.push(performance.now() - start); resolve(); });
        }));
        await sleep(20);
      }
      await Promise.all(hookRuns);
      const gone = await drain(h.dir, 180000);
      clearInterval(sampler);
      const workers = [...seen.values()].filter((p) => p.args.includes("--hook-worker"));
      longLived = workers.filter((p) => p.last - p.first > 1000).length;
      const cpuWorkers = workers.reduce((n, p) => n + p.cpu, 0);
      rowsOut.push([String(rep + 1), String(workers.length), String(peak), String(longLived), num(peakRss, 0), num(cpuWorkers, 2), num(median(latencies)) + " / " + num(max(latencies)),
        String(proxy.requests), num((Date.now() - t0) / 1000, 1), gone && !isLocked(path.join(h.cache, "antigravity.lock")) && !isLocked(path.join(h.cache, "antigravity-waiter.lock")) ? "yes" : "NO"]);
    }
    proxy.mode = { kind: "ack" };
    table(["rep", "workers started", "peak live processes", "workers that lived > 1 s", "peak total RSS MB", "workers' CPU s (sampled)", "hook wall ms (median / max)", "requests", "total s", "all exited, locks free"], rowsOut);
  }

  // ------------------------------------------------------------ faults -----
  if (want("faults")) {
    out("## Slow, unavailable, refusing and stuck servers");
    out();
    const d = ds.s();
    out(`Dataset: ${d.dbs} databases × ${d.rows} rows (a single request of about 200 KB; before v7 one per database). Foreground passes; the exit code is what the hook worker would report (1 = retry on the next run).`);
    out();
    const rowsOut: string[][] = [];
    const add = (label: string, runs: Run[], note = "") => rowsOut.push([...line(label, runs), note]);
    // Healthy and slow
    add("healthy (ack)", await repeat(REPEATS, () => run(makeHome("f-ack", d, url))));
    proxy.mode = { kind: "delay", ms: 1000 };
    add("slow: 1 s per request", await repeat(REPEATS, () => run(makeHome("f-slow", d, url))), "requests in series");
    // Refusing connections
    {
      const port = await freePort();
      const closed = `http://127.0.0.1:${port}`;
      const runs = await repeat(REPEATS, () => run(makeHome("f-refused", d, () => closed)));
      add("connection refused", runs, "fails at the first upload");
      const h = makeHome("f-refused2", d, () => closed);
      await run(h);
      add("connection refused, run again on the same state", await repeat(REPEATS, () => run(h)), "backing off: no request, no database read (before v7: the first database read again)");
    }
    // 429 / 503 with Retry-After
    for (const [code, retry] of [[429, "30"], [503, "30"]] as const) {
      proxy.mode = { kind: "status", code, retryAfter: retry };
      const h = makeHome(`f-${code}`, d, url);
      const first = await run(h);
      const again = await repeat(REPEATS, () => run(h));
      add(`${code} Retry-After ${retry}: first run`, [first]);
      add(`${code} Retry-After ${retry}: next runs while deferred`, again, "no request, no database read");
    }
    proxy.mode = { kind: "status", code: 500 };
    {
      const homes = Array.from({ length: REPEATS }, () => makeHome("f-500", d, url));
      add("500 without Retry-After: first run", await repeat(REPEATS, (i) => run(homes[i])));
      add("500 without Retry-After: next run", await repeat(REPEATS, (i) => run(homes[i])), "backing off (before v7: a new attempt each time)");
    }
    proxy.mode = { kind: "ack" };
    // Stuck servers (30 s urllib timeout)
    if (!QUICK) {
      proxy.mode = { kind: "hang" };
      add("server accepts but never answers", await repeat(3, () => run(makeHome("f-hang", d, url), [], { timeout: 120 })), "n = 3: 30 s socket timeout, then exit 1");
      proxy.mode = { kind: "trickle", everyMs: 10000 };
      add("server answers one byte every 10 s", await repeat(1, () => run(makeHome("f-trickle", d, url), [], { timeout: 100 })), "n = 1: 60 s deadline, then exit 1 (before v7: killed by the harness at 100 s)");
      proxy.mode = { kind: "ack" };
    }
    table([...HEAD, "note"], rowsOut);

    // Hooks while the server is stuck: workers must not accumulate.
    if (!QUICK) {
      out("Hooks every 2 s for 80 s while the server accepts requests and never answers (timeout 30 s):");
      out();
      proxy.mode = { kind: "hang" };
      const h = makeHome("f-hang-hooks", d, url);
      let peak = 0, peakRss = 0, started = 0;
      const sampler = setInterval(() => {
        const live = procs(h.dir);
        peak = Math.max(peak, live.length);
        peakRss = Math.max(peakRss, live.reduce((n, p) => n + p.rss, 0));
      }, 50);
      for (let i = 0; i < 40; i++) {
        spawn(PYTHON, [h.script, "--hook"], { env: h.env, stdio: ["pipe", "ignore", "ignore"] }).stdin.end("{}");
        started++;
        await sleep(2000);
      }
      const requestsWhileHooking = proxy.requests;
      const gone = await drain(h.dir, 120000);
      clearInterval(sampler);
      out(`${started} hooks, peak ${peak} live collector processes (${num(peakRss)} MB RSS summed), ${requestsWhileHooking} requests reached the server, all exited afterwards: ${gone}.`);
      out();
      proxy.mode = { kind: "ack" };
    }
  }

  // -------------------------------------------------------------- busy -----
  if (want("busy")) {
    out("## Busy conversation databases");
    out();
    const rowsOut: string[][] = [];
    // A rollout journal database held in an exclusive write transaction blocks readers (5 s of waiting per pass).
    {
      const d = cloneDataset(ds.s(), "busy-clone");
      const holders: Database.Database[] = [];
      const run1 = async (locked: number) => {
        for (const f of d.files.slice(0, locked)) { const db = new Database(f); db.exec("BEGIN EXCLUSIVE"); holders.push(db); }
        const r = await run(makeHome("busy", d, url));
        for (const db of holders.splice(0)) db.close();
        return r;
      };
      rowsOut.push(line("rollback-journal DBs: 0 of 10 locked (baseline)", await repeat(REPEATS, () => run1(0))));
      rowsOut.push(line("rollback-journal DBs: 1 of 10 locked exclusively", await repeat(REPEATS, () => run1(1))));
      rowsOut.push(line("rollback-journal DBs: 3 of 10 locked exclusively", await repeat(Math.min(REPEATS, 3), () => run1(3))));
    }
    // WAL databases: a writer inside an open transaction does not block readers.
    {
      const w = cloneDataset(ds.wal(), "wal-clone");
      const writers = w.files.slice(0, 5).map((f) => { const db = new Database(f); db.pragma("journal_mode = WAL"); db.exec("BEGIN IMMEDIATE"); return db; });
      const h = makeHome("wal", w, url);
      const first = await run(h);
      rowsOut.push(line("WAL DBs with 5 of 20 held by an open writer: first import", [first]));
      rowsOut.push(line("WAL DBs with 5 of 20 held by an open writer: steady", await repeat(REPEATS, () => run(h))));
      for (const db of writers) { db.exec("ROLLBACK"); db.close(); }
    }
    table(HEAD, rowsOut);
  }

  // ------------------------------------------------------------- quota -----
  if (want("quota")) {
    out("## Opt-in quota probe (stub `agy`, never the real CLI)");
    out();
    const bin = path.join(WORK, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const stub = `#!${PYTHON}
import json, os, sys, time, datetime
a = sys.argv[1:]
if a == ["--version"]:
    print("agy 1.5.26"); sys.exit(0)
open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "probing"), "w").write(str(time.time()))
time.sleep(float(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "delay")).read()))
now = time.time()
iso = lambda s: datetime.datetime.fromtimestamp(now + s, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
print(json.dumps({"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": [
  {"name": "Gemini", "buckets": [{"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.6, "reset_time": iso(7200)},
                                 {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.5, "reset_time": iso(86400)}]},
  {"name": "Claude/GPT", "buckets": [{"id": "3p-5h", "window": "5h", "remaining_fraction": 0.7, "reset_time": iso(7200)},
                                     {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.4, "reset_time": iso(86400)}]}]}}}))
`;
    fs.writeFileSync(path.join(bin, "agy"), stub, { mode: 0o755 });
    const setDelay = (s: number) => fs.writeFileSync(path.join(bin, "delay"), String(s));
    const d = ds.s();
    const withProbe = (label: string) => makeHome(label, d, url, { AI_ACTIVITY_ANTIGRAVITY_QUOTAS: "1", PATH: `${bin}:${process.env.PATH}` });
    const rowsOut: string[][] = [];
    setDelay(0);
    rowsOut.push(line("probe off, first import (baseline)", await repeat(REPEATS, () => run(makeHome("q-off", d, url)))));
    rowsOut.push(line("probe on, stub answers at once (first import + probe)", await repeat(REPEATS, () => run(withProbe("q-on")))));
    {
      const h = withProbe("q-throttle");
      await run(h);
      rowsOut.push(line("probe on, second run within 60 s (throttled)", await repeat(REPEATS, () => run(h))));
    }
    setDelay(3);
    rowsOut.push(line("probe on, stub takes 3 s", await repeat(Math.min(REPEATS, 3), () => run(withProbe("q-slow")))));
    if (!QUICK) {
      setDelay(120);
      rowsOut.push(line("probe on, stub hangs (30 s limit)", await repeat(2, () => run(withProbe("q-hang"), [], { timeout: 150 }))));
    }
    table(HEAD, rowsOut);

    // The probe must not hold the collection lock: a second worker uploads while the stub is still running.
    setDelay(8);
    const copy = cloneDataset(d, "quota-clone");
    const h = makeHome("q-overlap", copy, url, { AI_ACTIVITY_ANTIGRAVITY_QUOTAS: "1", PATH: `${bin}:${process.env.PATH}` });
    await run(h, [], { timeout: 60 }).then(() => undefined);
    fs.rmSync(path.join(bin, "probing"), { force: true });
    fs.rmSync(path.join(h.cache, "antigravity-quota.json"), { force: true });
    const long = run(h, [], { timeout: 60 });
    for (let i = 0; i < 200 && !fs.existsSync(path.join(bin, "probing")); i++) await sleep(50);
    appendRow(copy.files[0], 9001);
    const t0 = Date.now();
    proxy.reset();
    const second = await run(h, [], { timeout: 60 });
    const secondDone = Date.now() - t0;
    const stillProbing = isLocked(path.join(h.cache, "antigravity-quota.lock"));
    const firstResult = await long;
    out(`Overlap check (stub takes 8 s): a second pass started while the first probe was running finished in ${num(secondDone)} ms with exit ${second.rc}, uploading ${second.requests} request(s) of new usage, while the probe lock was ${stillProbing ? "still held" : "free"}; the first pass lasted ${num(firstResult.wall)} ms.`);
    out();
    setDelay(0);
  }

  out(`Load average at the end: ${os.loadavg().map((x) => x.toFixed(2)).join(" ")}.`);
}

let tornDown = false;
async function teardown() {
  if (tornDown) return;
  tornDown = true;
  proxy.server.closeAllConnections();
  proxy.server.close();
  if (realServer) await realServer.stop();
  if (option("--out")) fs.writeFileSync(option("--out")!, report.join("\n") + "\n");
  if (!flag("--keep")) {
    if (option("--dir")) for (const d of [...OWNED, "harness.py", "empty.py", "imports.py"]) fs.rmSync(path.join(WORK, d), { recursive: true, force: true });
    else fs.rmSync(WORK, { recursive: true, force: true });
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void teardown().then(() => process.exit(130)));
try {
  await main();
} finally {
  await teardown();
}
process.exit(0);
