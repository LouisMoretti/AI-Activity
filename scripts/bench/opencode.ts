// OpenCode collector overhead benchmark (issue #245, part of #194).
//
//   node scripts/bench/opencode.ts                 # the full matrix (about 20 minutes, 2 GB of disk at most)
//   node scripts/bench/opencode.ts --quick         # 1,000 / 10,000 messages, 3 runs
//   node scripts/bench/opencode.ts --help
//
// What it measures, on Linux only (it reads /proc, uses fcntl locks and POSIX
// time zone strings; Windows and macOS are not covered):
//
//  - the OpenCode plugin (collectors/opencode-plugin.js): the synchronous
//    cost of each trigger (OpenCode start, `session.idle`, a trigger while a
//    run is active) under Node and, when installed, Bun (what OpenCode runs
//    on: opencode-probe.mjs), and a burst of idle events;
//  - the collector (collectors/opencode.py) on fake opencode.db databases of
//    several sizes (OpenCode's own schema and indexes, deterministic
//    contents): first import, steady state (nothing changed), one or a
//    hundred new messages, cold page cache, a large `part` table, deep
//    subagent chains, a server that is down, refusing, slow or hung, runs
//    piling up on `opencode.lock`, and a database written while it is read;
//  - each collector run: wall time, CPU time (user + system), peak RSS,
//    bytes read and written (/proc/self/io: rchar / wchar count every
//    read() and write(), read_bytes / write_bytes only what reached the
//    disk), network requests and bytes (seen by a local sink server), and
//    the correctness of what was sent (every message once, the root session,
//    the counts), against the database's own contents.
//
// Wall time is noisy when other work shares the machine, so every figure is
// repeated (--runs, default 5) and reported as median and maximum; CPU time
// and peak RSS are the ones to compare.
//
// Nothing touches the real home: each run gets a temporary HOME (state files,
// locks), the databases live in a temporary directory (TMPDIR, so
// `TMPDIR=/big/disk node scripts/bench/opencode.ts` moves them), the server is
// a local sink or a throwaway real server (test/helpers.js), and nothing is
// read from OpenCode's own data.
//
// Options: --runs N, --sizes 1000,10000,100000, --scenarios a,b,c (see
// SCENARIOS), --script FILE (the collector to measure, e.g. another copy to
// compare), --ab OTHER.py (the `ab` scenario: that collector against --script, run by
// run, interleaved, because this machine's load drifts), --plugin FILE, --e2e-sizes 1000,10000 (sizes also run against a
// real server), --json FILE (raw results), --keep (keep the temporary data).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : (args[i + 1] ?? fallback);
};
const flag = (name: string): boolean => args.includes(`--${name}`);

const SCENARIOS = ["plugin", "plan", "sizes", "parts", "chains", "failures", "pileup", "writer", "tls", "ab", "e2e", "breakdown"] as const;
if (flag("help") || flag("h")) {
  console.log(`node scripts/bench/opencode.ts [--quick] [--runs N] [--sizes 1000,10000,100000]
  [--scenarios ${SCENARIOS.join(",")}] [--script FILE] [--plugin FILE]
  [--e2e-sizes 1000,10000] [--ab OTHER.py] [--json FILE] [--keep]`);
  process.exit(0);
}

const QUICK = flag("quick");
const RUNS = Number(opt("runs", QUICK ? "3" : "5"));
const SIZES = opt("sizes", QUICK ? "1000,10000" : "1000,10000,100000").split(",").map(Number);
const E2E_SIZES = opt("e2e-sizes", "1000,10000").split(",").map(Number);
const WANTED = new Set(opt("scenarios", SCENARIOS.filter((n) => n !== "ab").join(",")).split(","));
const SCRIPT = path.resolve(opt("script", path.join(ROOT, "collectors", "opencode.py")));
const PLUGIN = path.resolve(opt("plugin", path.join(ROOT, "collectors", "opencode-plugin.js")));
const KEEP = flag("keep");
const PYTHON = process.env.PYTHON || "python3";
// A POSIX rule with daylight saving: no tzdata needed, and the collector's
// per-message UTC offset lookup (time.localtime) is exercised like on a real machine.
const TZ = "CET-1CEST,M3.5.0,M10.5.0/3";
const BATCH = 400; // the collector's own batch size

// ---------------------------------------------------------------- small utils

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sorted = (v: number[]) => [...v].sort((a, b) => a - b);
const median = (v: number[]) => {
  const s = sorted(v);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};
const max = (v: number[]) => (v.length ? Math.max(...v) : NaN);
const pct = (v: number[], p: number) => {
  const s = sorted(v);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : NaN;
};
const num = (v: number, digits = 0) =>
  Number.isNaN(v) ? "-" : v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const mm = (v: number[], digits = 0) => `${num(median(v), digits)} / ${num(max(v), digits)}`;
const MB = 1024 * 1024;

function table(headers: string[], rows: string[][]) {
  console.log(`| ${headers.join(" | ")} |`);
  console.log(`|${headers.map((h, i) => (i === 0 ? " --- " : " ---: ")).join("|")}|`);
  for (const r of rows) console.log(`| ${r.join(" | ")} |`);
  console.log();
}
const log = (text: string) => console.error(`# ${text}`);

/** Deterministic random numbers (mulberry32): the same dataset on every machine. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "ai-activity-bench-opencode-"));
let counter = 0;
const tempDir = (prefix: string) => {
  const dir = path.join(work, `${prefix}-${counter++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

// ------------------------------------------------------------- fake database

interface Profile {
  messages: number;
  partsPerMessage: number;
  partBytes: number;
  /** One chain of this many nested sessions; every message is in the deepest ones. */
  chain?: number;
}
interface Expected {
  session: string;
  usage: Record<string, number>;
  provider: string;
  model: string;
  occurred: number;
}
interface Dataset {
  file: string;
  expected: Map<string, Expected>;
  lastUpdated: number;
  messages: number;
  sessions: number;
  bytes: number;
  messageBytes: number;
  partBytes: number;
  next: number;
  parents: Map<string, string | null>;
  rand: () => number;
}

const MODELS: [string, string][] = [
  ["anthropic", "claude-sonnet-5"], ["anthropic", "claude-opus-5-5"], ["openai", "gpt-6-astra"], ["opencode", "big-pickle"],
];
const FILLER = (() => {
  const r = prng(7);
  let s = "";
  while (s.length < 70_000) s += Math.floor(r() * 36 ** 6).toString(36).padStart(6, "0") + " ";
  return s;
})();
const T0 = Date.now() - 30 * 86400_000;

/**
 * OpenCode 1.19's schema (`message`, `part`, `session` and their indexes, as
 * the real database declares them; no foreign keys needed here). Sizes follow
 * a real database measured for shape only (never its contents): assistant
 * messages about 2.3 KB of JSON (some far larger), parts about 3.3 KB,
 * 25 messages per session, half of the sessions subagents.
 */
const SCHEMA = `
CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL,
  time_updated integer NOT NULL, data text NOT NULL);
CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL,
  time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text,
  slug text NOT NULL, directory text NOT NULL, path text, title text NOT NULL, version text NOT NULL,
  share_url text, summary_additions integer, summary_deletions integer, summary_files integer,
  summary_diffs text, metadata text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL,
  tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL,
  tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL,
  revert text, permission text, agent text, model text, time_created integer NOT NULL,
  time_updated integer NOT NULL, time_compacting integer, time_archived integer);
CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
CREATE INDEX part_message_id_id_idx ON part (message_id, id);
CREATE INDEX part_session_idx ON part (session_id);
CREATE INDEX session_project_idx ON session (project_id);
CREATE INDEX session_workspace_idx ON session (workspace_id);
CREATE INDEX session_parent_idx ON session (parent_id);`;

const msgId = (m: number) => `msg_${String(m).padStart(9, "0")}`;

/** One message row as OpenCode writes it; undefined `tokens` is a failed turn. */
function messageRow(d: Dataset, m: number, session: string, now: number | null = null) {
  const rand = d.rand;
  const created = now ?? T0 + m * 20_000;
  const id = msgId(m);
  if (m % 10 === 0) {
    const data = { role: "user", time: { created }, agent: "build", model: { providerID: "anthropic", modelID: "claude-sonnet-5" },
      summary: { title: FILLER.slice(0, 40), diffs: [] } };
    return { id, session, created, updated: created, data: JSON.stringify(data) };
  }
  const roll = rand();
  const [provider, model] = MODELS[Math.floor(rand() * MODELS.length)];
  let tokens: { total: number; input: number; output: number; reasoning: number; cache: { read: number; write: number } } | undefined;
  if (roll >= 0.03) {
    const zero = roll < 0.05;
    const input = zero ? 0 : 1 + Math.floor(rand() * 5000);
    const output = zero ? 0 : 1 + Math.floor(rand() * 3000);
    const reasoning = zero || rand() < 0.5 ? 0 : Math.floor(rand() * 800);
    const read = zero ? 0 : Math.floor(rand() * 100_000);
    const write = zero ? 0 : Math.floor(rand() * 20_000);
    tokens = { total: input + output + reasoning + read + write, input, output, reasoning, cache: { read, write } };
  }
  const completed = created + 1500;
  // 0.5 % of messages carry a very large body (tool results inlined by the client).
  const pad = rand() < 0.005 ? 60_000 : 1200 + Math.floor(rand() * 2200);
  const data = { role: "assistant", parentID: msgId(m - 1), providerID: provider, modelID: model, mode: "build", agent: "build",
    path: { cwd: "/home/user/project", root: "/home/user/project" }, cost: 0.0123, tokens,
    time: { created, completed }, finish: "stop", variant: "high", system: FILLER.slice(0, pad) };
  return { id, session, created, updated: completed, data: JSON.stringify(data), tokens, provider, model, completed };
}

function buildDb(file: string, p: Profile): Dataset {
  const rand = prng(42 + p.messages);
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = OFF");
  db.exec(SCHEMA);
  const parents = new Map<string, string | null>();
  const sessionCount = p.chain ?? Math.max(2, Math.round(p.messages / 25));
  const insertSession = db.prepare(`INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, summary_diffs,
    time_created, time_updated) VALUES (?, 'prj_1', ?, ?, '/home/user/project', 'a title', '1.19.6', ?, ?, ?)`);
  const roots: string[] = [];
  const children: string[] = [];
  db.transaction(() => {
    for (let i = 0; i < sessionCount; i++) {
      const id = `ses_${String(i).padStart(7, "0")}`;
      let parent: string | null = null;
      if (p.chain) parent = i > 0 ? `ses_${String(i - 1).padStart(7, "0")}` : null;
      else if (i > 0 && rand() < 0.5) {
        // A subagent of an earlier root, now and then of an earlier subagent (depth 2).
        parent = children.length && rand() < 0.2 ? children[Math.floor(rand() * children.length)] : roots[Math.floor(rand() * roots.length)];
      }
      (parent ? children : roots).push(id);
      parents.set(id, parent);
      insertSession.run(id, parent, `slug-${i}`, rand() < 0.3 ? FILLER.slice(0, 2000) : null, T0 + i, T0 + i);
    }
  })();
  const rootOf = (s: string): string => {
    let cur = s;
    while (parents.get(cur)) cur = parents.get(cur)!;
    return cur;
  };

  const d: Dataset = { file, expected: new Map(), lastUpdated: 0, messages: 0, sessions: sessionCount, bytes: 0,
    messageBytes: 0, partBytes: 0, next: 1, parents, rand };
  const insertMessage = db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)");
  const insertPart = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)");
  const partData = JSON.stringify({ type: "text", text: FILLER.slice(0, p.partBytes) });
  const deepest = p.chain ? Array.from({ length: Math.min(p.chain, 20) }, (_, i) => `ses_${String(p.chain! - 1 - i).padStart(7, "0")}`) : [];
  db.transaction(() => {
    for (let m = 1; m <= p.messages; m++) {
      const session = p.chain ? deepest[m % deepest.length] : `ses_${String(Math.min(sessionCount - 1, Math.floor((m - 1) / 25))).padStart(7, "0")}`;
      const row = messageRow(d, m, session);
      insertMessage.run(row.id, session, row.created, row.updated, row.data);
      for (let k = 0; k < p.partsPerMessage; k++) insertPart.run(`prt_${String(m).padStart(9, "0")}_${k}`, row.id, session, row.created, row.updated, partData);
      record(d, row, rootOf);
      d.messages = m;
    }
  })();
  d.next = p.messages + 1;
  db.pragma("wal_checkpoint(TRUNCATE)");
  const size = (name: string): number => {
    try {
      return (db.prepare("SELECT SUM(pgsize) AS s FROM dbstat WHERE name = ?").get(name) as { s: number }).s ?? 0;
    } catch {
      return 0;
    }
  };
  d.messageBytes = size("message");
  d.partBytes = size("part");
  db.close();
  d.bytes = fs.statSync(file).size;
  return d;
}

/** What the collector must send for a row, computed independently of it. */
function record(d: Dataset, row: ReturnType<typeof messageRow>, rootOf: (s: string) => string) {
  d.lastUpdated = Math.max(d.lastUpdated, row.updated);
  if (!row.tokens) return;
  const t = row.tokens;
  const usage = { input_tokens: t.input, output_tokens: t.output, reasoning_tokens: t.reasoning, cache_read_tokens: t.cache.read,
    cache_write_tokens: t.cache.write, total_tokens: t.total };
  if (!t.input && !t.output && !t.reasoning && !t.cache.read && !t.cache.write) {
    d.expected.delete(row.id);
    return;
  }
  d.expected.set(row.id, { session: rootOf(row.session), usage, provider: row.provider!, model: row.model!, occurred: Math.floor(row.completed! / 1000) });
}

/** Appends `count` new assistant messages (time_updated after everything so far) to the most recent session. */
function appendMessages(d: Dataset, count: number) {
  const db = new Database(d.file);
  db.pragma("journal_mode = WAL");
  const rootOf = (s: string): string => {
    let cur = s;
    while (d.parents.get(cur)) cur = d.parents.get(cur)!;
    return cur;
  };
  const session = [...d.parents.keys()].at(-1)!;
  const insert = db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      let m = d.next++;
      if (m % 10 === 0) m = d.next++;
      const row = messageRow(d, m, session, Math.max(Date.now(), d.lastUpdated + 5000) - 1500 + i * 2);
      insert.run(row.id, session, row.created, row.updated, row.data);
      record(d, row, rootOf);
    }
  })();
  db.close();
}

// ---------------------------------------------------------------- sink server

type Mode = { kind: "ok" } | { kind: "status"; code: number } | { kind: "hang" } | { kind: "delay"; ms: number } | { kind: "reset" };
interface Received {
  session: string;
  usage: Record<string, number>;
  provider: string;
  model: string;
  occurred: number;
  count: number;
}
interface Sink {
  url: string;
  mode: Mode;
  requests: number;
  reqBytes: number;
  respBytes: number;
  messages: Map<string, Received>;
  sockets: Set<net.Socket>;
  /** Answer 500 to every request after this many (Infinity: never). */
  failAfter: number;
  reset(): void;
  dropConnections(): void;
  close(): Promise<void>;
}

async function startSink(tls?: { key: string; cert: string }): Promise<Sink> {
  const sink: Sink = {
    url: "", mode: { kind: "ok" }, requests: 0, reqBytes: 0, respBytes: 0, messages: new Map(), sockets: new Set(), failAfter: Infinity,
    reset() {
      this.failAfter = Infinity;
      this.requests = 0;
      this.reqBytes = 0;
      this.respBytes = 0;
      this.messages = new Map();
    },
    dropConnections() {
      for (const s of this.sockets) s.destroy();
    },
    close: () => new Promise<void>((resolve) => {
      sink.dropConnections();
      server.close(() => resolve());
    }),
  };
  const handler = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    sink.requests++;
    sink.reqBytes += body.length;
    const mode: Mode = sink.requests > sink.failAfter ? { kind: "status", code: 500 } : sink.mode;
    if (mode.kind === "hang") return; // the socket stays open, no answer
    if (mode.kind === "reset") return request.socket.destroy();
    if (mode.kind === "delay") await sleep(mode.ms);
    const answer = mode.kind === "status" ? JSON.stringify({ error: "refused" }) : (() => {
      const payload = JSON.parse(body.toString()) as { messages?: any[] };
      for (const m of payload.messages ?? []) {
        const seen = sink.messages.get(m.message_id);
        sink.messages.set(m.message_id, { session: m.session_id, usage: m.usage, provider: m.provider_id, model: m.model_id,
          occurred: m.occurred_at, count: (seen?.count ?? 0) + 1 });
      }
      return JSON.stringify({ ok: true, messages: payload.messages?.length ?? 0 });
    })();
    sink.respBytes += answer.length;
    response.writeHead(mode.kind === "status" ? mode.code : 200, { "content-type": "application/json" });
    response.end(answer);
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.on(tls ? "secureConnection" : "connection", (s: net.Socket) => {
    sink.sockets.add(s);
    s.on("close", () => sink.sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  sink.url = `${tls ? "https" : "http"}://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return sink;
}

/** An address nothing listens on (connection refused at once). */
async function closedUrl(): Promise<string> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

/** How a message differs from what the database holds: 0 means every message arrived with the right session and counts. */
function mismatches(expected: Map<string, Expected>, sink: Sink): number {
  let bad = 0;
  for (const [id, e] of expected) {
    const r = sink.messages.get(id);
    if (!r || r.session !== e.session || r.provider !== e.provider || r.model !== e.model || r.occurred !== e.occurred
      || JSON.stringify(r.usage) !== JSON.stringify(e.usage)) bad++;
  }
  for (const id of sink.messages.keys()) if (!expected.has(id)) bad++;
  return bad;
}

// ---------------------------------------------------------- measured collector

/**
 * Runs the collector under this wrapper, in the same process (runpy), so its
 * own CPU time, peak RSS and /proc/self/io are read at exit: no /usr/bin/time
 * needed. Interpreter start-up is included in CPU and RSS (see the "no
 * database" row for that floor). `evict` files are dropped from the page
 * cache first (posix_fadvise DONTNEED: no root needed), for cold-cache runs.
 */
const HARNESS = `
import json, os, resource, runpy, sys, time
script, out = sys.argv[1], sys.argv[2]
for path in sys.argv[3:]:
    try:
        fd = os.open(path, os.O_RDONLY)
        os.fsync(fd)
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
        os.close(fd)
    except OSError:
        pass
t0 = time.perf_counter()
code = 0
try:
    runpy.run_path(script, run_name="__main__")
except SystemExit as e:
    code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
wall = time.perf_counter() - t0
r = resource.getrusage(resource.RUSAGE_SELF)
io = {}
try:
    for line in open("/proc/self/io"):
        k, v = line.split(":")
        io[k] = int(v)
except OSError:
    pass
with open(out, "w") as f:
    json.dump({"code": code, "wall": wall, "user": r.ru_utime, "sys": r.ru_stime, "rss": r.ru_maxrss * 1024,
               "rchar": io.get("rchar", 0), "wchar": io.get("wchar", 0), "read_bytes": io.get("read_bytes", 0),
               "write_bytes": io.get("write_bytes", 0), "inblock": r.ru_inblock, "oublock": r.ru_oublock}, f)
sys.exit(code)
`;
const harnessFile = path.join(work, "harness.py");
fs.writeFileSync(harnessFile, HARNESS);

interface Run {
  code: number;
  wallMs: number; // the process, start to exit, seen from here (interpreter start-up included)
  cpuMs: number;
  userMs: number;
  sysMs: number;
  rssMB: number;
  readMB: number; // rchar: every read() call, the page cache included
  diskReadMB: number; // read_bytes: what reached the disk
  writeKB: number;
  diskWriteKB: number;
  requests: number;
  reqKB: number;
  stderr: string;
}

interface RunOptions {
  home: string;
  db: string;
  url: string;
  sink?: Sink;
  evict?: string[];
  script?: string;
  key?: string;
  timeoutMs?: number;
  /** A CA file the collector trusts (SSL_CERT_FILE), for the TLS scenario. */
  ca?: string;
}

function collectorEnv(o: { home: string; db: string; url: string; key?: string; ca?: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: o.home, USERPROFILE: o.home, TZ,
    OPENCODE_DB: o.db, AI_ACTIVITY_URL: o.url, AI_ACTIVITY_KEY: o.key ?? "ak_bench_key", LANG: "C.UTF-8" };
  if (o.ca) env.SSL_CERT_FILE = o.ca;
  return env;
}

async function runCollector(o: RunOptions): Promise<Run> {
  const out = path.join(o.home, `metrics-${counter++}.json`);
  fs.mkdirSync(o.home, { recursive: true });
  const before = o.sink ? { requests: o.sink.requests, reqBytes: o.sink.reqBytes } : { requests: 0, reqBytes: 0 };
  const t0 = performance.now();
  const child = spawn(PYTHON, [harnessFile, o.script ?? SCRIPT, out, ...(o.evict ?? [])], { env: collectorEnv(o), stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  const timer = setTimeout(() => child.kill("SIGKILL"), o.timeoutMs ?? 600_000);
  const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
  clearTimeout(timer);
  const wallMs = performance.now() - t0;
  let m: Record<string, number> = {};
  try {
    m = JSON.parse(fs.readFileSync(out, "utf8"));
  } catch { /* killed: no metrics */ }
  return {
    code: code ?? -1, wallMs, cpuMs: ((m.user ?? 0) + (m.sys ?? 0)) * 1000, userMs: (m.user ?? 0) * 1000, sysMs: (m.sys ?? 0) * 1000,
    rssMB: (m.rss ?? 0) / MB, readMB: (m.rchar ?? 0) / MB, diskReadMB: (m.read_bytes ?? 0) / MB, writeKB: (m.wchar ?? 0) / 1024,
    diskWriteKB: (m.write_bytes ?? 0) / 1024, requests: (o.sink?.requests ?? 0) - before.requests,
    reqKB: ((o.sink?.reqBytes ?? 0) - before.reqBytes) / 1024, stderr: stderr.trim(),
  };
}

const COLUMNS = ["wall ms", "CPU ms (user+sys)", "peak RSS MB", "read MB (rchar)", "disk read MB", "written KB", "requests", "sent KB"];
const cells = (runs: Run[]) => [
  mm(runs.map((r) => r.wallMs)), mm(runs.map((r) => r.cpuMs)), mm(runs.map((r) => r.rssMB), 1), mm(runs.map((r) => r.readMB), 1),
  mm(runs.map((r) => r.diskReadMB), 1), mm(runs.map((r) => r.writeKB), 1), mm(runs.map((r) => r.requests)), mm(runs.map((r) => r.reqKB), 1),
];
const results: Record<string, unknown> = {};
const failedRuns = (label: string, runs: Run[], expected = false) => {
  const bad = runs.filter((r) => r.code !== 0);
  if (expected) return;
  if (bad.length) console.log(`> ${label}: ${bad.length} of ${runs.length} runs exited non-zero: ${bad[0].stderr.slice(0, 200)}\n`);
};

async function repeat(n: number, fn: (i: number) => Promise<Run>): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < n; i++) runs.push(await fn(i));
  return runs;
}

const fmtSize = (n: number) => n.toLocaleString("en-US");
const describe = (d: Dataset, p: Profile) =>
  `${fmtSize(d.messages)} messages (${fmtSize(d.expected.size)} with tokens), ${fmtSize(d.sessions)} sessions, ${p.partsPerMessage} part(s) of ${p.partBytes} B per message; ` +
  `file ${num(d.bytes / MB, 0)} MB (message table ${num(d.messageBytes / MB, 0)} MB, part table ${num(d.partBytes / MB, 0)} MB)`;

// ------------------------------------------------------------------- plugin

/** A stub for ai-activity-opencode.py: logs when each run starts and ends, and sleeps PROBE_NAP seconds. */
const STUB = `
import os, time
log, nap = os.environ["PROBE_LOG"], float(os.environ.get("PROBE_NAP", "0"))
def w(kind):
    with open(log, "a") as f:
        f.write("%s %d %.6f\\n" % (kind, os.getpid(), time.time()))
w("start")
time.sleep(nap)
w("end")
`;

interface ProbeConfig {
  plugin: string;
  log: string;
  ballastMB: number;
  mode: "cost" | "burst" | "real-burst";
  samples: number;
  events: number;
  intervalMs: number;
  marker: string;
}

const PROBE = path.join(path.dirname(fileURLToPath(import.meta.url)), "opencode-probe.mjs");
/** The runtimes that can host the plugin here: OpenCode itself runs on Bun, so it is measured too when installed. */
const RUNTIMES = [process.execPath, ...(spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0 ? ["bun"] : [])];

/** Runs the plugin in a separate process of that runtime: what it costs OpenCode's own process. */
async function runProbe(cfg: ProbeConfig, env: NodeJS.ProcessEnv, runtime = process.execPath): Promise<any> {
  const child = spawn(runtime, [PROBE, JSON.stringify(cfg)], { env, stdio: ["ignore", "pipe", "inherit"] });
  let text = "";
  child.stdout.on("data", (c) => (text += c));
  await new Promise((resolve) => child.on("exit", resolve));
  return JSON.parse(text.trim().split("\n").at(-1)!);
}

/** A temporary ~/.config/opencode with the real plugin and a script next to it. */
function pluginHome(script: string | null) {
  const home = tempDir("plugin-home");
  const config = path.join(home, ".config", "opencode");
  fs.mkdirSync(path.join(config, "plugins"), { recursive: true });
  const plugin = path.join(config, "plugins", "ai-activity.js");
  fs.writeFileSync(plugin, fs.readFileSync(PLUGIN));
  fs.writeFileSync(path.join(config, "ai-activity-opencode.py"), script === null ? STUB : fs.readFileSync(script));
  return { home, plugin, log: path.join(home, "probe.log"), scriptPath: path.join(config, "ai-activity-opencode.py") };
}

async function pluginScenario() {
  console.log("## OpenCode plugin: synchronous cost of each trigger\n");
  console.log(`A stub script replaces the collector, so only the plugin's own work is timed: \`AIActivity()\` (OpenCode start: it also spawns), ` +
    `a \`session.idle\` that spawns, a \`session.idle\` while a run is active (sets a flag), and an unrelated event. ` +
    `${RUNS * 12} samples per row except where noted; the rows with 512 MB hold that much extra resident memory in the host process, which a fork has to account for. ` +
    `OpenCode runs on Bun: ${RUNTIMES.length > 1 ? "Bun is measured too" : "Bun is not installed here (e.g. `nix-shell -p bun`), so only Node is measured: a proxy, whose spawn differs"}.\n`);
  const rows: string[][] = [];
  for (const runtime of RUNTIMES) {
    for (const ballastMB of [0, 512]) {
      const h = pluginHome(null);
      const r = await runProbe({ plugin: h.plugin, log: h.log, ballastMB, mode: "cost", samples: RUNS * 12, events: 0, intervalMs: 0, marker: "" },
        { ...process.env, HOME: h.home, USERPROFILE: h.home, PROBE_LOG: h.log, PROBE_NAP: "0" }, runtime);
      const row = (label: string, v: number[]) => rows.push([r.runtime, label, `${ballastMB} MB`, String(v.length), num(median(v), 3), num(pct(v, 95), 3), num(max(v), 3)]);
      row("start: AIActivity() incl. spawn", r.init);
      row("session.idle, spawns", r.idle);
      row("session.idle during a run", r.coalesced);
      rows.push([r.runtime, "other event", `${ballastMB} MB`, "1", num(r.other, 3), "-", num(r.other, 3)]);
      results[`plugin-cost-${r.runtime}-${ballastMB}`] = r;
    }
  }
  table(["runtime", "trigger", "extra resident memory in host", "samples", "median ms", "p95 ms", "max ms"], rows);

  for (const runtime of RUNTIMES) {
    const h = pluginHome(null);
    const events = 2000;
    const burst = await runProbe({ plugin: h.plugin, log: h.log, ballastMB: 0, mode: "burst", samples: 0, events, intervalMs: 0, marker: "" },
      { ...process.env, HOME: h.home, USERPROFILE: h.home, PROBE_LOG: h.log }, runtime);
    console.log(`Burst (${burst.runtime}): ${events} \`session.idle\` events back to back while each run lasts 0.3 s: ${burst.runs} runs started ` +
      `(expected 2: the active one, then one more for everything that arrived meanwhile), at most ${burst.peakConcurrent} live at once; ` +
      `per-event cost median ${num(median(burst.costs), 3)} ms, max ${num(max(burst.costs), 3)} ms.\n`);
    results[`pluginBurst-${burst.runtime}`] = { runs: burst.runs, peak: burst.peakConcurrent };
  }
}

// ------------------------------------------------------------------ scenarios

async function plan(sink: Sink) {
  // EXPLAIN QUERY PLAN of the collector's own statements on a small database of the real schema.
  console.log("## Query plans (SQLite " + spawnSync(PYTHON, ["-c", "import sqlite3;print(sqlite3.sqlite_version)"], { encoding: "utf8" }).stdout.trim() + " as bundled with this Python)\n");
  const file = path.join(tempDir("plan"), "plan.db");
  buildDb(file, { messages: 2000, partsPerMessage: 1, partBytes: 100 });
  const py = `
import importlib.util, os, sqlite3, sys
spec = importlib.util.spec_from_file_location("c", sys.argv[1]); c = importlib.util.module_from_spec(spec)
os.environ["OPENCODE_DB"] = sys.argv[2]; spec.loader.exec_module(c)
db = sqlite3.connect("file:%s?mode=ro" % sys.argv[2], uri=True)
for name, sql, params in (("message query (since = last)", c.QUERY, (1,)), ("session map", "SELECT id, parent_id FROM session", ()),
                          ("one session by id (alternative)", "SELECT parent_id FROM session WHERE id = ?", ("x",))):
    print(name + ": " + "; ".join(r[3] for r in db.execute("EXPLAIN QUERY PLAN " + sql, params)))
`;
  const out = spawnSync(PYTHON, ["-c", py, SCRIPT, file], { encoding: "utf8" });
  console.log("```\n" + (out.stdout || out.stderr).trim() + "\n```\n");
  void sink;
}

const stateOf = (home: string) => path.join(home, ".cache", "ai-activity", "opencode.json");
/** As if the back-off left by a failed run had passed. */
function endBackOff(home: string) {
  const all = JSON.parse(fs.readFileSync(stateOf(home), "utf8"));
  for (const target of Object.values(all.targets as Record<string, { retry?: unknown }>)) delete target.retry;
  fs.writeFileSync(stateOf(home), JSON.stringify(all));
}
const profileFor = (size: number): Profile =>
  // Parts follow the measured shape (about 4 parts of 3.3 KB per message); the largest history keeps them small to bound the disk use.
  size >= 100_000 ? { messages: size, partsPerMessage: 1, partBytes: 1500 } : { messages: size, partsPerMessage: 4, partBytes: 3300 };

async function rowsOf(label: string, runs: Run[], out: string[][], expectedToFail = false) {
  out.push([label, String(runs.length), ...cells(runs)]);
  failedRuns(label, runs, expectedToFail);
}

/** The collector with nothing to do: Python start-up alone, and the collector with no database (it returns at once). */
async function floors(sink: Sink) {
  const dir = tempDir("floor");
  const noop = path.join(dir, "noop.py");
  fs.writeFileSync(noop, "pass\n");
  const rows: string[][] = [];
  await rowsOf("python3, empty script", await repeat(RUNS, () => runCollector({ home: path.join(dir, "h1"), db: "", url: sink.url, sink, script: noop })), rows);
  await rowsOf("collector, no database", await repeat(RUNS, () => runCollector({ home: path.join(dir, "h2"), db: path.join(dir, "missing.db"), url: sink.url, sink })), rows);
  console.log("## Floors\n");
  console.log("The Python interpreter alone, and the collector when `opencode.db` does not exist (it returns before any work).\n");
  table(["run", "runs", ...COLUMNS], rows);
}

async function sizesScenario(sink: Sink) {
  console.log("## Collector runtime by history size\n");
  console.log(`Median / maximum over ${RUNS} runs, against a local sink that accepts everything (the figures are the collector's, not a server's). ` +
    `Wall time includes interpreter start-up. "first import" starts with no state file: the whole history is read, converted and uploaded in batches of ${BATCH}. ` +
    `"steady" is the next run with nothing new (the state keeps the last message's \`time_updated\` and the query is \`>=\`, so the last message is read and sent again). ` +
    `"steady, cold cache" evicts the database files from the page cache first (posix_fadvise DONTNEED). "+1" and "+100" append that many assistant messages before each run. ` +
    `"read MB" is rchar (every read() including the page cache), "disk read MB" read_bytes.\n`);
  const summary: string[][] = [];
  const dead = await closedUrl();
  for (const size of SIZES) {
    const dir = tempDir(`size-${size}`);
    const profile = profileFor(size);
    log(`building ${size} messages`);
    const d = buildDb(path.join(dir, "opencode.db"), profile);
    console.log(`### ${fmtSize(size)} messages\n\nDataset: ${describe(d, profile)}.\n`);
    const rows: string[][] = [];
    const wal = [d.file, d.file + "-wal", d.file + "-shm"];
    sink.mode = { kind: "ok" };

    let home = "";
    const first = await repeat(RUNS, async (i) => {
      home = path.join(dir, `home-${i}`);
      sink.reset();
      const r = await runCollector({ home, db: d.file, url: sink.url, sink });
      if (i === 0) {
        const bad = mismatches(d.expected, sink);
        console.log(`Accuracy of the first import: ${fmtSize(sink.messages.size)} messages received, ${fmtSize(d.expected.size)} expected, ${bad} differ (id, root session, model, time or counts); ` +
          `${[...sink.messages.values()].filter((m) => m.count > 1).length} sent more than once.\n`);
      }
      return r;
    });
    await rowsOf("first import", first, rows);
    const steady = await repeat(RUNS, () => runCollector({ home, db: d.file, url: sink.url, sink }));
    await rowsOf("steady (nothing new)", steady, rows);
    await rowsOf("steady, cold cache", await repeat(RUNS, () => runCollector({ home, db: d.file, url: sink.url, sink, evict: wal })), rows);
    await rowsOf("+1 message", await repeat(RUNS, () => { appendMessages(d, 1); return runCollector({ home, db: d.file, url: sink.url, sink }); }), rows);
    await rowsOf("+100 messages", await repeat(RUNS, () => { appendMessages(d, 100); return runCollector({ home, db: d.file, url: sink.url, sink }); }), rows);
    await rowsOf("first import, server unreachable (no state, fails at the first POST)",
      await repeat(RUNS, (i) => runCollector({ home: path.join(dir, `dead-${i}`), db: d.file, url: dead, sink })), rows, true);
    table(["run", "runs", ...COLUMNS], rows);
    const bad = mismatches(d.expected, sink);
    console.log(`After the incremental runs: ${bad} of ${fmtSize(d.expected.size)} messages differ from the database.\n`);
    summary.push([fmtSize(size), `${num(d.bytes / MB)} MB`, num(median(first.map((r) => r.cpuMs)) / d.expected.size * 1000, 1), mm(steady.map((r) => r.cpuMs)), mm(steady.map((r) => r.readMB), 1)]);
    results[`size-${size}`] = { first, steady };

    if (WANTED.has("breakdown")) await breakdown(d);
    if (WANTED.has("e2e") && E2E_SIZES.includes(size)) await e2e(d, profile);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log("### Summary\n");
  table(["messages", "database", "first import CPU µs / message", "steady CPU ms (med / max)", "steady read MB (med / max)"], summary);
}

/** Where a run's time goes, on the largest steps of read(): one process, warm cache, milliseconds. */
async function breakdown(d: Dataset) {
  const py = `
import importlib.util, json, os, sqlite3, sys, time
spec = importlib.util.spec_from_file_location("c", sys.argv[1]); c = importlib.util.module_from_spec(spec)
os.environ["OPENCODE_DB"] = sys.argv[2]; spec.loader.exec_module(c)
last = int(sys.argv[3])
db = sqlite3.connect("file:%s?mode=ro" % sys.argv[2], uri=True)
def t(label, f):
    s = time.process_time(); r = f(); print("%s\\t%.1f" % (label, (time.process_time() - s) * 1000)); return r
if hasattr(c, "roots"): t("session map (roots)", lambda: c.roots(db))
t("scan only: count(*) WHERE time_updated >= last", lambda: db.execute("SELECT count(*) FROM message WHERE time_updated >= ?", (last,)).fetchone())
t("steady query (since = last) fetched", lambda: db.execute(c.QUERY, (last,)).fetchall())
t("role filter alone over all rows", lambda: db.execute("SELECT count(*) FROM message WHERE json_extract(data, '$.role') = 'assistant'").fetchone())
t("full query (since = 0) fetched", lambda: db.execute(c.QUERY, (0,)).fetchall())
rows = t("read(0): query + entries + session roots", lambda: c.read(0))
t("json.dumps of every batch", lambda: [json.dumps({"messages": [e for _, e in rows[i:i + 400]]}) for i in range(0, len(rows), 400)])
`;
  const out = spawnSync(PYTHON, ["-c", py, SCRIPT, d.file, String(d.lastUpdated)], { encoding: "utf8", env: { ...collectorEnv({ home: tempDir("bd"), db: d.file, url: "http://127.0.0.1:9" }) } });
  const rows = out.stdout.trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
  console.log(`Breakdown of one run's steps (CPU ms, one process, warm cache; ${fmtSize(d.expected.size)} messages with tokens):\n`);
  table(["step", "CPU ms"], rows.map(([a, b]) => [a, num(Number(b), 1)]));
  if (out.status !== 0) console.log("> breakdown failed: " + out.stderr.slice(0, 300) + "\n");
}

/** The same database against a throwaway real server: what arrives, what dedup does on a second run. */
async function e2e(d: Dataset, profile: Profile) {
  const helpers: any = await import(pathToFileURL(path.join(ROOT, "test", "helpers.js")).href);
  const srv = await helpers.startServer();
  try {
    const key = (await helpers.newDevice(srv.base, "bench")).key;
    const home = tempDir("e2e-home");
    const total = (await helpers.req(srv.base, "GET", "/api/u/admin/summary?tool=opencode", { headers: helpers.asNewClient() })).json.total;
    const expectedTokens = [...d.expected.values()].reduce((a, e) => a + e.usage.total_tokens, 0);
    const expectedSessions = new Set([...d.expected.values()].map((e) => e.session)).size;
    const read = async () => (await helpers.req(srv.base, "GET", "/api/u/admin/summary?tool=opencode", { headers: helpers.asNewClient() })).json.total;
    void total;
    const rows: string[][] = [];
    const a = await runCollector({ home, db: d.file, url: srv.base, key });
    const one = (r: Run) => [num(r.wallMs), num(r.cpuMs), num(r.rssMB, 1), num(r.readMB, 1)];
    rows.push(["first import", ...one(a)]);
    const t1 = await read();
    const b = await runCollector({ home, db: d.file, url: srv.base, key });
    rows.push(["second run (dedup)", ...one(b)]);
    const t2 = await read();
    console.log(`Against a real throwaway server (one run each, ${describe(d, profile).split(";")[0]}):\n`);
    table(["run", ...COLUMNS.slice(0, 4)], rows);
    console.log(`Server after the first import: ${t1.events}/${d.expected.size} events, ${t1.tokens}/${expectedTokens} tokens, ${t1.sessions}/${expectedSessions} sessions; ` +
      `after the second run: ${t2.events} events, ${t2.tokens} tokens (unchanged: ${t1.events === t2.events && t1.tokens === t2.tokens}).\n`);
  } finally {
    await srv.stop();
  }
}

async function partsScenario(sink: Sink) {
  console.log("## Does a large `part` table slow reads?\n");
  console.log(`10,000 messages; only the number of \`part\` rows per message changes (3.3 KB each, the shape of a real database). The collector never reads \`part\`: ` +
    `first import and steady-state figures should not move with it.\n`);
  const rows: string[][] = [];
  for (const partsPerMessage of [0, 4, 12]) {
    const dir = tempDir("parts");
    const profile: Profile = { messages: 10_000, partsPerMessage, partBytes: 3300 };
    const d = buildDb(path.join(dir, "opencode.db"), profile);
    sink.mode = { kind: "ok" };
    let home = "";
    const first = await repeat(RUNS, (i) => runCollector({ home: (home = path.join(dir, `h${i}`)), db: d.file, url: sink.url, sink }));
    const steady = await repeat(RUNS, () => runCollector({ home, db: d.file, url: sink.url, sink }));
    const cold = await repeat(RUNS, () => runCollector({ home, db: d.file, url: sink.url, sink, evict: [d.file, d.file + "-wal", d.file + "-shm"] }));
    const label = `${partsPerMessage} parts/message (file ${num(d.bytes / MB)} MB, part table ${num(d.partBytes / MB)} MB)`;
    rows.push([label, "first import", mm(first.map((r) => r.cpuMs)), mm(first.map((r) => r.readMB), 1), mm(first.map((r) => r.diskReadMB), 1)]);
    rows.push([label, "steady", mm(steady.map((r) => r.cpuMs)), mm(steady.map((r) => r.readMB), 1), mm(steady.map((r) => r.diskReadMB), 1)]);
    rows.push([label, "steady, cold cache", mm(cold.map((r) => r.cpuMs)), mm(cold.map((r) => r.readMB), 1), mm(cold.map((r) => r.diskReadMB), 1)]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  table(["database", "run", "CPU ms (med / max)", "read MB (med / max)", "disk read MB (med / max)"], rows);
}

async function chainsScenario(sink: Sink) {
  console.log("## Subagent chains (the parent walk)\n");
  console.log(`10,000 messages, all in the 20 deepest sessions of one chain of N nested sessions (a real database's deepest chain is 2). ` +
    `The collector walks \`parent_id\` from each message's session to its root.\n`);
  const rows: string[][] = [];
  for (const chain of [1, 10, 100, 1000]) {
    const dir = tempDir("chain");
    const d = buildDb(path.join(dir, "opencode.db"), { messages: 10_000, partsPerMessage: 0, partBytes: 0, chain });
    sink.mode = { kind: "ok" };
    const runs = await repeat(RUNS, (i) => { sink.reset(); return runCollector({ home: path.join(dir, `h${i}`), db: d.file, url: sink.url, sink }); });
    rows.push([`chain of ${chain}`, mm(runs.map((r) => r.cpuMs)), mm(runs.map((r) => r.wallMs)), mm(runs.map((r) => r.rssMB), 1), String(mismatches(d.expected, sink))]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  table(["sessions in the chain", "first import CPU ms", "wall ms", "peak RSS MB", "messages differing"], rows);
}

async function failuresScenario(sink: Sink) {
  console.log("## Server slow, refusing, unreachable or hung\n");
  console.log(`10,000 messages of backlog (no state file), ${RUNS} runs each (one for the hung server: the collector's per-request timeout is 60 s). ` +
    `"next trigger" is a second run right after, with the state the first one left (since version 4 a failed run leaves a back-off: the next one stops before its read).\n`);
  const dir = tempDir("fail");
  const d = buildDb(path.join(dir, "opencode.db"), profileFor(10_000));
  const dead = await closedUrl();
  const rows: string[][] = [];
  const notes: string[] = [];
  const state = (h: string) => fs.existsSync(stateOf(h));
  const run = (label: string, url: string, n: number, mode: Mode) => async () => {
    sink.reset();
    sink.mode = mode;
    const runs = await repeat(n, (i) => runCollector({ home: path.join(dir, `${label}-${i}`), db: d.file, url, sink }));
    await rowsOf(label, runs, rows, true);
    const next = await repeat(n, (i) => runCollector({ home: path.join(dir, `${label}-${i}`), db: d.file, url, sink }));
    await rowsOf(`${label}, next trigger`, next, rows, true);
    return runs;
  };
  const refused = await run("unreachable (connection refused)", dead, RUNS, { kind: "ok" })();
  notes.push(`connection refused: exit codes ${[...new Set(refused.map((r) => r.code))]}, state file written: ${refused.some((r, i) => state(path.join(dir, `unreachable (connection refused)-${i}`)))}`);
  const http500 = await run("HTTP 500", sink.url, RUNS, { kind: "status", code: 500 })();
  notes.push(`HTTP 500: exit codes ${[...new Set(http500.map((r) => r.code))]}, ${http500[0].requests} request(s) per run, state file written: ${http500.some((r, i) => state(path.join(dir, `HTTP 500-${i}`)))}`);
  await run("slow server (200 ms per answer)", sink.url, RUNS, { kind: "delay", ms: 200 })();
  const hung = await run("hung server (accepts, never answers)", sink.url, 1, { kind: "hang" })();
  notes.push(`hung server: exit code ${hung[0].code} after ${num(hung[0].wallMs / 1000, 1)} s; ${hung[0].stderr.split("\n").at(-1)}`);
  sink.dropConnections();
  table(["server", "runs", ...COLUMNS], rows);
  for (const n of notes) console.log(`- ${n}`);
  console.log();

  // Part of the backlog accepted, then the server refuses: progress is kept per accepted batch.
  sink.reset();
  sink.mode = { kind: "ok" };
  sink.failAfter = 5;
  const home = path.join(dir, "partial");
  const partial = await runCollector({ home, db: d.file, url: sink.url, sink });
  const stored = JSON.parse(fs.readFileSync(stateOf(home), "utf8")).targets;
  const saved = Object.values(stored as Record<string, Record<string, number>>)[0][d.file];
  sink.failAfter = Infinity;
  endBackOff(home);
  const resumed = await runCollector({ home, db: d.file, url: sink.url, sink });
  const sentTwice = [...sink.messages.values()].filter((m) => m.count > 1).length;
  console.log(`Partial failure: the server accepted 5 batches then answered 500 (exit ${partial.code}, ${partial.requests} requests, state saved at message ${saved ? Math.round((saved - T0) / 20_000) : "none"}); ` +
    `the next run, its back-off over, sent ${resumed.requests} request(s) and finished (${mismatches(d.expected, sink)} messages differ from the database, ${sentTwice} sent twice).\n`);
  fs.rmSync(dir, { recursive: true, force: true });
}

const alive = (marker: string): number[] =>
  spawnSync("ps", ["-Aww", "-o", "pid=,args="], { encoding: "utf8" }).stdout.split("\n")
    .filter((l) => l.includes(marker) && !l.includes("opencode-probe")).map((l) => Number(l.trim().split(/\s+/)[0]));
const ticks = (pid: number): number => {
  try {
    const f = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return Number(f[11]) + Number(f[12]); // utime + stime, clock ticks (100 per second)
  } catch {
    return NaN;
  }
};
async function gone(marker: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (alive(marker).length && Date.now() < end) await sleep(100);
  return alive(marker).length === 0;
}

async function pileupScenario(sink: Sink) {
  console.log("## Runs piling up behind a hung server\n");
  const dir = tempDir("pile");
  const d = buildDb(path.join(dir, "opencode.db"), profileFor(1000));
  const K = 10;
  sink.reset();
  sink.mode = { kind: "hang" };
  const home = path.join(dir, "home");
  const marker = harnessFile;
  const runs = Array.from({ length: K }, () => runCollector({ home, db: d.file, url: sink.url, sink }));
  await sleep(1500);
  const pids = alive(marker);
  const t1 = pids.map(ticks);
  await sleep(5000);
  const t2 = pids.map(ticks);
  const waiting = pids.length - 1;
  const cpu = pids.map((p, i) => ((t2[i] - t1[i]) / 5) * 10).filter((v) => !Number.isNaN(v)); // ms of CPU per second (10 ms ticks)
  console.log(`${K} collectors started at once (several OpenCode instances, or a cron run next to the plugin) while the server accepts and never answers: ` +
    `${pids.length} processes alive after 6.5 s, the server saw ${sink.requests} request(s) (one holds \`opencode.lock\`, the others wait on it, polling every 100 ms). ` +
    `CPU over the next 5 s, per process: median ${num(median(cpu), 1)} ms per second, maximum ${num(max(cpu), 1)} (${waiting} of them waiting; 10 ms clock ticks).\n`);
  sink.mode = { kind: "ok" };
  sink.dropConnections();
  const done = await Promise.all(runs);
  // The run whose request was cut leaves a back-off, which stops the ones that waited for it.
  if (fs.existsSync(stateOf(home))) endBackOff(home);
  await runCollector({ home, db: d.file, url: sink.url, sink });
  console.log(`Once the hung connection is cut all ${K} finish (exit codes ${[...new Set(done.map((r) => r.code))]}); after one more run, any back-off over, ${sink.requests} requests in total, ` +
    `${mismatches(d.expected, sink)} messages differ from the database.\n`);

  // The plugin in front of the real collector: one run at a time per OpenCode process.
  const h = pluginHome(SCRIPT);
  sink.reset();
  sink.mode = { kind: "hang" };
  const r = await runProbe({ plugin: h.plugin, log: h.log, ballastMB: 0, mode: "real-burst", samples: 0, events: 50, intervalMs: 100, marker: h.scriptPath },
    { ...collectorEnv({ home: h.home, db: d.file, url: sink.url }) });
  sink.mode = { kind: "ok" };
  sink.dropConnections();
  const finished = await gone(h.scriptPath);
  console.log(`Through the plugin (one OpenCode process): 50 \`session.idle\` events over 5 s against the hung server leave at most ${r.peakProcesses} collector process(es) alive at once; ` +
    `all gone after the server answers: ${finished}.\n`);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** A second process that writes to opencode.db like OpenCode streaming a reply: frequent updates of the newest message, a new one now and then, checkpoints. */
async function writer(cfg: { file: string; from: number }) {
  const db = new Database(cfg.file);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  let next = cfg.from;
  let id = msgId(next);
  let output = 10;
  let n = 0;
  let inserts = 0;
  const parent = (db.prepare("SELECT session_id FROM message WHERE id = ?").get(msgId(next - 1)) as { session_id: string }).session_id;
  const upsert = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET time_updated = excluded.time_updated, data = excluded.data`);
  const body = (o: number, t: number) => JSON.stringify({ role: "assistant", providerID: "anthropic", modelID: "claude-sonnet-5",
    tokens: { total: 1000 + o, input: 1000, output: o, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: t, completed: t } });
  const stop = () => {
    console.log(JSON.stringify({ updates: n, inserts }));
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  for (;;) {
    const t = Date.now();
    if (n % 20 === 0) {
      id = msgId(next++);
      output = 10;
      inserts++;
    } else output += 7;
    upsert.run(id, parent, t, t, body(output, t));
    if (n % 500 === 0) db.pragma("wal_checkpoint(PASSIVE)");
    n++;
    await sleep(1);
  }
}

async function writerScenario(sink: Sink) {
  console.log("## Database written while the collector reads it\n");
  const dir = tempDir("writer");
  const d = buildDb(path.join(dir, "opencode.db"), profileFor(10_000));
  sink.mode = { kind: "ok" };
  sink.reset();
  const w = spawn(process.execPath, [fileURLToPath(import.meta.url), "--writer", JSON.stringify({ file: d.file, from: d.next })], { stdio: ["ignore", "pipe", "inherit"] });
  let wout = "";
  w.stdout.on("data", (c) => (wout += c));
  await sleep(500);
  const home = path.join(dir, "home");
  const rows: string[][] = [];
  const first = await runCollector({ home, db: d.file, url: sink.url, sink });
  rows.push(["first import while written", "1", ...cells([first])]);
  const steady = await repeat(RUNS, () => runCollector({ home, db: d.file, url: sink.url, sink }));
  await rowsOf("steady while written", steady, rows);
  w.kill("SIGTERM");
  await new Promise((resolve) => w.on("exit", resolve));
  const stats = JSON.parse(wout.trim().split("\n").at(-1) ?? "{}");
  const final = await runCollector({ home, db: d.file, url: sink.url, sink });
  rows.push(["final run after the writer stopped", "1", ...cells([final])]);
  table(["run", "runs", ...COLUMNS], rows);
  // Compare with the database itself, read independently.
  const db = new Database(d.file, { readonly: true });
  const parents = new Map((db.prepare("SELECT id, parent_id FROM session").all() as { id: string; parent_id: string | null }[]).map((r) => [r.id, r.parent_id]));
  const rootOf = (s: string): string => { let c = s; while (parents.get(c)) c = parents.get(c)!; return c; };
  const expected = new Map<string, Expected>();
  for (const r of db.prepare("SELECT id, session_id, data FROM message").all() as { id: string; session_id: string; data: string }[]) {
    const m = JSON.parse(r.data);
    const t = m.tokens;
    if (m.role !== "assistant" || !t) continue;
    const u = { input_tokens: t.input, output_tokens: t.output, reasoning_tokens: t.reasoning, cache_read_tokens: t.cache.read, cache_write_tokens: t.cache.write, total_tokens: t.total };
    if (!(u.input_tokens || u.output_tokens || u.reasoning_tokens || u.cache_read_tokens || u.cache_write_tokens)) continue;
    expected.set(r.id, { session: rootOf(r.session_id), usage: u, provider: m.providerID, model: m.modelID, occurred: Math.floor((m.time.completed ?? m.time.created) / 1000) });
  }
  db.close();
  console.log(`The writer committed ${stats.updates} updates and ${stats.inserts} new messages (about 1,000 transactions per second, a WAL checkpoint every 500) while ${RUNS + 1} collector runs read the database: ` +
    `exit codes ${[...new Set([first, ...steady, final].map((r) => r.code))]}; after the final run ${mismatches(expected, sink)} of ${fmtSize(expected.size)} messages differ from the database (final counts of the partial messages included).\n`);
  fs.rmSync(dir, { recursive: true, force: true });
}


/** Two collectors, interleaved run by run (this machine's load drifts by minutes: back-to-back sets are not comparable). */
async function abScenario(sink: Sink) {
  const other = opt("ab", "");
  if (!other) {
    console.log("## A/B\n\nSkipped: pass `--ab OTHER.py` (e.g. the collector as of main) to compare it with `--script`, run by run.\n");
    return;
  }
  const scripts: [string, string][] = [["other", path.resolve(other)], ["this", SCRIPT]];
  console.log(`## A/B: \`${path.relative(ROOT, scripts[0][1])}\` (other) against \`${path.relative(ROOT, SCRIPT)}\` (this), interleaved\n`);
  const rows: string[][] = [];
  for (const size of SIZES) {
    const dir = tempDir(`ab-${size}`);
    const d = buildDb(path.join(dir, "opencode.db"), profileFor(size));
    sink.mode = { kind: "ok" };
    const first: Record<string, Run[]> = { other: [], this: [] };
    const steady: Record<string, Run[]> = { other: [], this: [] };
    const homes: Record<string, string> = {};
    for (let i = 0; i < RUNS; i++) {
      for (const [name, script] of scripts) {
        homes[name] = path.join(dir, `${name}-${i}`);
        sink.reset();
        first[name].push(await runCollector({ home: homes[name], db: d.file, url: sink.url, sink, script }));
        if (mismatches(d.expected, sink)) console.log(`> ${name}: the first import differs from the database`);
      }
      for (const [name, script] of scripts) steady[name].push(await runCollector({ home: homes[name], db: d.file, url: sink.url, sink, script }));
    }
    for (const [what, set] of [["first import", first], ["steady (nothing new)", steady]] as const) {
      for (const [name] of scripts) {
        const r = set[name];
        rows.push([fmtSize(size), what, name, mm(r.map((x) => x.cpuMs)), mm(r.map((x) => x.wallMs)), mm(r.map((x) => x.rssMB), 1), mm(r.map((x) => x.readMB), 1), mm(r.map((x) => x.requests)), mm(r.map((x) => x.reqKB))]);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  table(["messages", "run", "collector", "CPU ms", "wall ms", "peak RSS MB", "read MB", "requests", "sent KB"], rows);
}

async function tlsScenario(sink: Sink) {
  console.log("## HTTPS (what a real server costs the client)\n");
  if (spawnSync("openssl", ["version"]).status !== 0) {
    console.log("Skipped: needs the `openssl` command to make a throwaway certificate (e.g. `nix-shell -p openssl`).\n");
    return;
  }
  const dir = tempDir("tls");
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1"], { encoding: "utf8" });
  if (made.status !== 0) throw new Error("openssl failed: " + made.stderr);
  // The trust store is the system's bundle plus this certificate: loading a real bundle is part of what a real HTTPS post costs.
  const system = spawnSync(PYTHON, ["-c", "import ssl;print(ssl.get_default_verify_paths().cafile or '')"], { encoding: "utf8" }).stdout.trim();
  const bundle = path.join(dir, "bundle.pem");
  fs.writeFileSync(bundle, (system && fs.existsSync(system) ? fs.readFileSync(system, "utf8") + "\n" : "") + fs.readFileSync(cert, "utf8"));
  const certs = fs.readFileSync(bundle, "utf8").split("BEGIN CERTIFICATE").length - 1;
  const secure = await startSink({ key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") });
  try {
    const d = buildDb(path.join(dir, "opencode.db"), profileFor(10_000));
    console.log(`The same 10,000-message database against the plain-HTTP sink and a local HTTPS one (a throwaway certificate, trusted next to ${certs - 1} system ones through SSL_CERT_FILE; TLS 1.3 on the loopback, so no network latency). ` +
      `The collector opens a new connection for every request.\n`);
    const rows: string[][] = [];
    for (const [label, target] of [["http", sink], ["https", secure]] as const) {
      let home = "";
      const first = await repeat(RUNS, (i) => runCollector({ home: (home = path.join(dir, `${label}-${i}`)), db: d.file, url: target.url, sink: target, ca: cert }));
      await rowsOf(`${label}: first import`, first, rows);
      await rowsOf(`${label}: steady (nothing new)`, await repeat(RUNS, () => runCollector({ home, db: d.file, url: target.url, sink: target, ca: bundle })), rows);
    }
    table(["run", "runs", ...COLUMNS], rows);
    console.log("(Over HTTPS \"written KB\" also counts the request bytes: TLS writes with write(), plain HTTP with send().)\n");
  } finally {
    await secure.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const sink = await startSink();
  try {
    console.log(`# OpenCode collector overhead (issue #245)\n`);
    const py = spawnSync(PYTHON, ["-c", "import sqlite3,sys;print(sys.version.split()[0], sqlite3.sqlite_version)"], { encoding: "utf8" }).stdout.trim().split(" ");
    console.log(`Date: ${new Date().toISOString().slice(0, 10)}. Host: ${os.cpus().length} x ${os.cpus()[0].model.trim()}, ${num(os.totalmem() / 1024 ** 3, 1)} GB RAM, ${os.type()} ${os.release()}; ` +
      `Python ${py[0]}, SQLite ${py[1]}, Node ${process.version}. Runs per figure: ${RUNS}. Collector: \`${path.relative(ROOT, SCRIPT)}\`, plugin: \`${path.relative(ROOT, PLUGIN)}\`.\n`);
    if (WANTED.has("plugin")) await pluginScenario();
    if (WANTED.has("plan")) await plan(sink);
    if (WANTED.has("sizes")) {
      await floors(sink);
      await sizesScenario(sink);
    }
    if (WANTED.has("parts")) await partsScenario(sink);
    if (WANTED.has("chains")) await chainsScenario(sink);
    if (WANTED.has("failures")) await failuresScenario(sink);
    if (WANTED.has("pileup")) await pileupScenario(sink);
    if (WANTED.has("writer")) await writerScenario(sink);
    if (WANTED.has("tls")) await tlsScenario(sink);
    if (WANTED.has("ab")) await abScenario(sink);
    const json = opt("json", "");
    if (json) fs.writeFileSync(json, JSON.stringify(results, null, 1));
  } finally {
    await sink.close();
    if (!KEEP) fs.rmSync(work, { recursive: true, force: true });
    else console.error(`# kept ${work}`);
  }
}

if (args[0] === "--writer") await writer(JSON.parse(args[1]));
else await main();
