// Overhead benchmark of the Claude Code collector (collectors/claude-code.py), issue #241.
//
//   node scripts/bench/claude-code.ts [--reps 5] [--only first,steady,status,burst,server,single,xl]
//                                     [--sizes 100,1000,10000] [--json out.json]
//
// COLLECTOR_SCRIPT=<file> measures another copy of the collector. Linux only (the meter uses /proc, waitid and a child subreaper). Nothing
// touches the real home: every run uses a temporary HOME (BENCH_DIR, default
// the system temp directory; ~1 GB free for the largest dataset) and a
// throwaway real server on a temporary database (test/helpers.js), reached
// through a counting proxy that can also refuse, slow down or hang.
//
// What is measured, per run, through scripts/bench/process-meter.py:
//   hook      the command Claude Code waits for (`--hook`, or the statusLine
//             command): wall time from spawn to exit, CPU (user+sys), peak RSS.
//   detached  every process it leaves behind (the `--worker` run): CPU, peak
//             RSS, bytes read/written by read()/write() calls (rchar/wchar: files,
//             including the interpreter's own imports; not sockets), wall time,
//             process count. Exact rusage from wait4, not sampled.
//   network   requests, bytes sent and non-2xx answers, counted by the proxy.
// Wall clock is noisy (other jobs share the machine): compare CPU and RSS.
// Every cell is "median (max)" over the repetitions.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "..", "..");
// COLLECTOR_SCRIPT: measure another copy of the collector (e.g. an earlier version, to compare).
const SCRIPT = process.env.COLLECTOR_SCRIPT || path.join(ROOT, "collectors", "claude-code.py");
const METER = path.join(import.meta.dirname, "process-meter.py");
const helpers: any = await import(new URL("../../test/helpers.js", import.meta.url).href);

// ---------------------------------------------------------------- options

const argv = process.argv.slice(2);
const option = (name: string, fallback: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const REPS = Number(option("reps", "5"));
const ONLY = new Set(option("only", "base,first,steady,status,burst,server,single,xl").split(","));
const SIZES = option("sizes", "100,1000,10000").split(",").map(Number);
const JSON_OUT = option("json", "");
const BENCH_DIR = process.env.BENCH_DIR || os.tmpdir();
if (process.platform !== "linux") throw new Error("this benchmark measures Linux only");

// ---------------------------------------------------------------- dataset

/** What one Anthropic message id weighs in the transcripts: `real` follows this machine's own ~/.claude/projects. */
const PROFILES = {
  // 2.06 assistant entries and ~8 other lines (tool results, attachments, queue records) per id, 5.2 KB per line: ~53 KB per id.
  real: { assistantBytes: 2000, fillerLines: 8, fillerBytes: 6100 },
  // Assistant entries and almost nothing else: stresses message count and file count, not parsing of bulk.
  compact: { assistantBytes: 1000, fillerLines: 1, fillerBytes: 200 },
};
type Profile = keyof typeof PROFILES;
const PAD = "The quick brown fox jumps over the lazy dog. ".repeat(200);
const PER_MESSAGE = 2 + 100 + 1000; // tokens of one message besides its output
const outputOf = (i: number) => 50 + (i % 200);

interface Dataset {
  home: string;
  ids: number;
  files: string[];
  bytes: number;
  tokens: number;
  profile: Profile;
}

const iso = (i: number) => new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString();

function lines(i: number, session: string, profile: Profile) {
  const p = PROFILES[profile];
  const assistant = (output: number, pad: number) => JSON.stringify({
    type: "assistant", sessionId: session, timestamp: iso(i), uuid: `u-${i}-${output}`,
    message: { id: `msg_bench_${String(i).padStart(8, "0")}`, model: "claude-opus-5-5",
      content: [{ type: "text", text: PAD.slice(0, pad) }],
      usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: output,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100 },
        service_tier: "standard", inference_geo: "not_available", speed: "standard" } },
  }) + "\n";
  const pad = Math.max(0, p.assistantBytes - 420);
  let out = assistant(3, pad) + assistant(outputOf(i), pad); // a partial entry, then the final one
  for (let k = 0; k < p.fillerLines; k++) {
    out += JSON.stringify({ type: k % 2 ? "attachment" : "user", sessionId: session, message: { content: PAD.slice(k, k + p.fillerBytes - 90) } }) + "\n";
  }
  return out;
}

/** ~20 ids per file (this machine: 2,384 ids in 123 files), 40 % of the files subagents'; or everything in one file. */
function makeHistory(name: string, ids: number, profile: Profile, { single = false } = {}): Dataset {
  const home = fs.mkdtempSync(path.join(BENCH_DIR, `bench-${name}-`));
  const nfiles = single ? 1 : Math.max(1, Math.round(ids / 20));
  const sessions = Math.max(1, Math.ceil(nfiles * 0.6));
  const files: string[] = [];
  for (let f = 0; f < nfiles; f++) {
    const s = f % sessions;
    const dir = path.join(home, ".claude", "projects", `-work-${s % Math.max(1, Math.ceil(sessions / 10))}`);
    const file = f < sessions ? path.join(dir, `sess-${s}.jsonl`) : path.join(dir, `sess-${s}`, "subagents", `agent-${f}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    files.push(file);
  }
  const fds = files.map((f) => fs.openSync(f, "w"));
  let bytes = 0;
  let tokens = 0;
  for (let i = 0; i < ids; i++) {
    const f = i % nfiles;
    const text = lines(i, `sess-${f % sessions}`, profile);
    fs.writeSync(fds[f], text);
    bytes += text.length;
    tokens += PER_MESSAGE + outputOf(i);
  }
  fds.forEach((fd) => fs.closeSync(fd));
  return { home, ids, files, bytes, tokens, profile };
}

/** `n` new ids appended to the first `spread` files (a few sessions being worked in). */
function append(ds: Dataset, n: number, spread = 3) {
  for (let k = 0; k < n; k++) {
    const i = ds.ids++;
    const f = k % spread;
    const text = lines(i, `sess-${f % Math.max(1, Math.ceil(ds.files.length * 0.6))}`, ds.profile);
    fs.appendFileSync(ds.files[f], text);
    ds.bytes += text.length;
    ds.tokens += PER_MESSAGE + outputOf(i);
  }
}

const mb = (n: number) => (n / 1e6).toFixed(n >= 1e8 ? 0 : 1);
const describe = (ds: Dataset) => `${ds.ids.toLocaleString("en")} ids, ${ds.files.length.toLocaleString("en")} files, ${mb(ds.bytes)} MB (${ds.profile})`;

// ---------------------------------------------------------------- proxy

type Mode =
  | { kind: "forward"; delayMs?: number }
  | { kind: "down" }
  | { kind: "status"; code: number; retryAfter?: number }
  | { kind: "hang" }
  | { kind: "failAfter"; ok: number; code: number };

interface Hit { t: number; bytes: number; status: number }

/** A counting proxy in front of the real server, which can be told to misbehave. */
async function startProxy(target: string) {
  let mode: Mode = { kind: "forward" };
  let accepted = 0;
  const hits: Hit[] = [];
  const sockets = new Set<net.Socket>();
  const t0 = Date.now();
  const server = http.createServer((inReq, inRes) => {
    const chunks: Buffer[] = [];
    inReq.on("data", (c) => chunks.push(c));
    inReq.on("end", async () => {
      const body = Buffer.concat(chunks);
      const m = mode;
      const answer = (status: number, headers: Record<string, string> = {}, payload = "{}") => {
        hits.push({ t: Date.now() - t0, bytes: body.length, status });
        inRes.writeHead(status, { "content-type": "application/json", ...headers });
        inRes.end(payload);
      };
      if (m.kind === "hang") return; // never answers: the collector's 60 s timeout ends it
      if (m.kind === "status") return answer(m.code, m.retryAfter ? { "retry-after": String(m.retryAfter) } : {}, JSON.stringify({ ok: false }));
      if (m.kind === "failAfter" && accepted >= m.ok) return answer(m.code, { "retry-after": "1" }, JSON.stringify({ ok: false }));
      if (m.kind === "forward" && m.delayMs) await new Promise((r) => setTimeout(r, m.delayMs));
      const out = http.request(target + inReq.url, { method: inReq.method, headers: { ...inReq.headers, host: new URL(target).host } }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c) => parts.push(c));
        res.on("end", () => {
          hits.push({ t: Date.now() - t0, bytes: body.length, status: res.statusCode ?? 0 });
          if ((res.statusCode ?? 0) < 300) accepted++;
          inRes.writeHead(res.statusCode ?? 502, res.headers);
          inRes.end(Buffer.concat(parts));
        });
      });
      out.on("error", () => answer(502));
      out.end(body);
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  const listen = (port = 0) => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  await listen();
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    resetAccepted: () => { accepted = 0; },
    /** "down": the port refuses connections (ECONNREFUSED), as a stopped server does. */
    async set(next: Mode) {
      const wasDown = mode.kind === "down";
      mode = next;
      if (next.kind === "down" && !wasDown) { sockets.forEach((s) => s.destroy()); await new Promise((r) => server.close(r)); }
      else if (next.kind !== "down" && wasDown) await listen(port);
    },
    async close() { sockets.forEach((s) => s.destroy()); await new Promise((r) => server.close(r)).catch(() => {}); },
  };
}
type Proxy = Awaited<ReturnType<typeof startProxy>>;

// ---------------------------------------------------------------- meter

interface Rec { pid: number; direct: boolean; start: number; exit: number; user: number; sys: number; rss_kb: number; io: Record<string, number>; status: number }

function meter(command: string[], env: Record<string, string>, { burst = 1, intervalMs = 0, stdin = "", stdinSequence }: { burst?: number; intervalMs?: number; stdin?: string; stdinSequence?: string[] } = {}): Promise<Rec[]> {
  const args = [METER, "--burst", String(burst), "--interval-ms", String(intervalMs), "--stdin", stdin, "--env-json", JSON.stringify(env)];
  let file = "";
  if (stdinSequence) { // too long for a command line
    file = path.join(BENCH_DIR, `bench-stdin-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify(stdinSequence));
    args.push("--stdin-sequence-file", file);
  }
  const p = spawn("python3", [...args, "--", ...command], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  p.stdout.on("data", (c) => (out += c));
  return new Promise((resolve, reject) => {
    p.on("exit", (code) => {
      if (file) fs.rmSync(file, { force: true });
      if (code === 0) resolve(JSON.parse(out).launched);
      else reject(new Error(`meter exited ${code}`));
    });
  });
}

const collector = (home: string, proxy: Proxy, key: string, extra: Record<string, string> = {}) => ({
  HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"),
  AI_ACTIVITY_URL: proxy.url, AI_ACTIVITY_KEY: key, ...extra,
});
const HOOK = ["python3", SCRIPT, "--hook"];
const STATUS = ["python3", SCRIPT];
const HOOK_JSON = JSON.stringify({ session_id: "sess-0", transcript_path: "/x/y.jsonl", cwd: "/work", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "x".repeat(1500) } });
const statusJson = (session: string, pct: number) => JSON.stringify({
  session_id: session, transcript_path: "/x/y.jsonl", cwd: "/work", model: { id: "claude-opus-5-5", display_name: "Opus" },
  workspace: { current_dir: "/work", project_dir: "/work" }, version: "3.0.0", output_style: { name: "default" },
  cost: { total_cost_usd: 1.5, total_duration_ms: 1e6, total_api_duration_ms: 9e5, total_lines_added: 10, total_lines_removed: 2 },
  context_window: { total_input_tokens: 1e5, total_output_tokens: 5e3, context_window_size: 200000, used_percentage: pct,
    current_usage: { input_tokens: 2, output_tokens: 300, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 } },
  exceeds_200k_tokens: false,
  rate_limits: { five_hour: { used_percentage: 12.5, resets_at: Math.floor(Date.now() / 1000) + 3600 }, seven_day: { used_percentage: 30, resets_at: Math.floor(Date.now() / 1000) + 86400 } },
});

// ---------------------------------------------------------------- statistics and tables

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };
const max = (xs: number[]) => (xs.length ? Math.max(...xs) : NaN);
const percentile = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

type Sample = Record<string, number>;

/** One run's figures. `net` = the proxy's hits during the run. */
function sample(recs: Rec[], net: Hit[]): Sample {
  const hook = recs.filter((r) => r.direct);
  const work = recs.filter((r) => !r.direct);
  const cpu = (r: Rec) => (r.user + r.sys) * 1000;
  const first = Math.min(...recs.map((r) => r.start));
  return {
    hook_ms: median(hook.map((r) => (r.exit - r.start) * 1000)),
    hook_max_ms: max(hook.map((r) => (r.exit - r.start) * 1000)),
    hook_cpu_ms: median(hook.map(cpu)),
    hook_rss_mb: max(hook.map((r) => r.rss_kb / 1024)),
    workers: work.length,
    worker_cpu_ms: sum(work.map(cpu)),
    worker_rss_mb: max(work.map((r) => r.rss_kb / 1024)),
    worker_wall_s: work.length ? Math.max(...work.map((r) => r.exit)) - Math.min(...work.map((r) => r.start)) : 0,
    read_mb: sum(work.map((r) => r.io.rchar ?? 0)) / 1e6,
    write_mb: sum(work.map((r) => r.io.wchar ?? 0)) / 1e6,
    requests: net.length,
    sent_mb: sum(net.map((h) => h.bytes)) / 1e6,
    refused: net.filter((h) => h.status >= 300).length,
    total_cpu_ms: sum(recs.map(cpu)),
    ...peaks(recs, first),
  };
}

/** The most processes alive at once (workers only, and all). */
function peaks(recs: Rec[], _first: number) {
  const at = (rs: Rec[]) => {
    const events = rs.flatMap((r) => [[r.start, 1], [r.exit, -1]] as [number, number][]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let live = 0, top = 0;
    for (const [, d] of events) top = Math.max(top, (live += d));
    return top;
  };
  return { peak_workers: at(recs.filter((r) => !r.direct)), peak_procs: at(recs) };
}

const f0 = (n: number) => (Number.isNaN(n) ? "-" : Number.isInteger(n) ? String(n) : n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
interface Column { title: string; key: string; scale?: number }
const results: Record<string, unknown> = {};

function table(title: string, columns: Column[], rows: [string, Sample[]][]) {
  const head = ["", ...columns.map((c) => c.title)];
  const body = rows.map(([label, runs]) => [label, ...columns.map((c) => {
    const xs = runs.map((r) => r[c.key] * (c.scale ?? 1));
    return `${f0(median(xs))} (${f0(max(xs))})`;
  })]);
  const out = [`\n### ${title}\n`, `| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...body.map((r) => `| ${r.join(" | ")} |`)];
  console.log(out.join("\n"));
  results[title] = rows.map(([label, runs]) => ({ label, runs }));
}

const IMPORT_COLUMNS: Column[] = [
  { title: "hook ms", key: "hook_ms" }, { title: "hook CPU ms", key: "hook_cpu_ms" },
  { title: "worker wall s", key: "worker_wall_s" }, { title: "worker CPU s", key: "worker_cpu_ms", scale: 0.001 },
  { title: "worker peak RSS MB", key: "worker_rss_mb" }, { title: "read MB", key: "read_mb" }, { title: "written KB", key: "write_mb", scale: 1000 },
  { title: "requests", key: "requests" }, { title: "sent MB", key: "sent_mb" },
];
const BURST_COLUMNS: Column[] = [
  { title: "hook ms (median of hooks)", key: "hook_ms" }, { title: "slowest hook ms", key: "hook_max_ms" }, { title: "workers", key: "workers" }, { title: "peak workers", key: "peak_workers" },
  { title: "peak procs", key: "peak_procs" }, { title: "total CPU s", key: "total_cpu_ms", scale: 0.001 },
  { title: "worker wall s", key: "worker_wall_s" }, { title: "peak RSS MB", key: "worker_rss_mb" }, { title: "requests", key: "requests" }, { title: "refused", key: "refused" },
];

// ---------------------------------------------------------------- scenarios

/** A fresh server, device key and proxy; `run` gets them, and they are stopped after. */
async function withServer<T>(run: (s: { base: string; key: string; proxy: Proxy; events: () => Promise<{ events: number; total_tokens: number }> }) => Promise<T>) {
  const srv = await helpers.startServer();
  const proxy = await startProxy(srv.base);
  try {
    const { key } = await helpers.newDevice(srv.base, "bench");
    const events = async () => (await helpers.req(srv.base, "GET", "/api/u/admin/stats?days=730")).json;
    return await run({ base: srv.base, key, proxy, events });
  } finally {
    await proxy.close();
    await srv.stop();
  }
}

const cache = (home: string) => path.join(home, ".cache", "ai-activity");
const wipeCache = (home: string) => fs.rmSync(cache(home), { recursive: true, force: true });
const check = (ok: boolean, what: string) => { if (!ok) throw new Error(`accuracy check failed: ${what}`); };

/** First import of `ds` on a fresh server, `reps` times (each on its own server, so rows are really stored). */
async function firstImport(ds: Dataset, reps: number) {
  const runs: Sample[] = [];
  for (let r = 0; r < reps; r++) {
    wipeCache(ds.home);
    runs.push(await withServer(async ({ key, proxy, events }) => {
      const recs = await meter(HOOK, collector(ds.home, proxy, key), { stdin: HOOK_JSON });
      const stats = await events();
      check(stats.events === ds.ids && stats.total_tokens === ds.tokens, `first import stored ${stats.events}/${ds.ids} messages, ${stats.total_tokens}/${ds.tokens} tokens`);
      return sample(recs, proxy.hits);
    }));
  }
  return runs;
}

/** On one server: import `ds`, then the steady state (no new data) and then a few new messages, `reps` times each. */
async function steadyState(ds: Dataset, reps: number) {
  return withServer(async ({ key, proxy, events }) => {
    wipeCache(ds.home);
    const env = collector(ds.home, proxy, key);
    await meter(HOOK, env, { stdin: HOOK_JSON });
    check((await events()).events === ds.ids, "steady-state import");
    const idle: Sample[] = [], few: Sample[] = [];
    for (let r = 0; r < reps; r++) {
      const from = proxy.hits.length;
      idle.push(sample(await meter(HOOK, env, { stdin: HOOK_JSON }), proxy.hits.slice(from)));
    }
    for (let r = 0; r < reps; r++) {
      append(ds, 5);
      const from = proxy.hits.length;
      few.push(sample(await meter(HOOK, env, { stdin: HOOK_JSON }), proxy.hits.slice(from)));
    }
    const stats = await events();
    check(stats.events === ds.ids && stats.total_tokens === ds.tokens, `steady state stored ${stats.events}/${ds.ids}`);
    return { idle, few };
  });
}

async function main() {
  const t0 = Date.now();
  console.log(`# Claude Code collector overhead (issue #241)\n`);
  const py = await new Promise<string>((resolve) => { const p = spawn("python3", ["-c", "import sys,platform;print(platform.python_version())"]); let o = ""; p.stdout.on("data", (c) => (o += c)); p.on("exit", () => resolve(o.trim())); });
  console.log(`Environment: ${os.cpus()[0].model}, ${os.cpus().length} threads, ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB RAM, ${os.type()} ${os.release()}, Python ${py}, Node ${process.version}; ${REPS} repetitions, cells are median (max).`);
  console.log(`Load average at start: ${os.loadavg().map((x) => x.toFixed(2)).join(" ")}.`);

  if (ONLY.has("base")) {
    // The floor: the interpreter alone, and the hook with nothing to read.
    const empty = fs.mkdtempSync(path.join(BENCH_DIR, "bench-empty-"));
    const runs: Record<string, Sample[]> = { "python3 -c pass": [], "--hook, no transcripts": [], "statusLine, nothing to report": [] };
    await withServer(async ({ key, proxy }) => {
      for (let r = 0; r < REPS; r++) {
        runs["python3 -c pass"].push(sample(await meter(["python3", "-c", "pass"], {}), []));
        const from = proxy.hits.length;
        runs["--hook, no transcripts"].push(sample(await meter(HOOK, collector(empty, proxy, key), { stdin: HOOK_JSON }), proxy.hits.slice(from)));
        runs["statusLine, nothing to report"].push(sample(await meter(STATUS, collector(empty, proxy, key), { stdin: "{}" }), proxy.hits.slice(from)));
      }
    });
    fs.rmSync(empty, { recursive: true, force: true });
    table("Floor: interpreter start-up and an idle hook", [
      { title: "command ms", key: "hook_ms" }, { title: "command CPU ms", key: "hook_cpu_ms" }, { title: "command RSS MB", key: "hook_rss_mb" },
      { title: "detached procs", key: "workers" }, { title: "detached CPU ms", key: "worker_cpu_ms" }, { title: "detached RSS MB", key: "worker_rss_mb" },
    ], Object.entries(runs));
  }

  const sizes = SIZES;
  const kept = new Map<number, Dataset>();
  const wantFirst = ONLY.has("first"), wantSteady = ONLY.has("steady");
  if (wantFirst || wantSteady) {
    const first: [string, Sample[]][] = [], idle: [string, Sample[]][] = [], few: [string, Sample[]][] = [];
    const described: string[] = [];
    for (const n of sizes) {
      const ds = makeHistory(`real-${n}`, n, "real");
      described.push(`- ${describe(ds)}`);
      try {
        if (wantFirst) first.push([`${n.toLocaleString("en")} ids (${mb(ds.bytes)} MB, ${ds.files.length} files)`, await firstImport(ds, REPS)]);
        if (wantSteady) {
          const s = await steadyState(ds, REPS);
          const label = `${n.toLocaleString("en")} ids (${ds.files.length} files)`;
          idle.push([label, s.idle]);
          few.push([label, s.few]);
        }
      } finally {
        if (n === 1000 && (ONLY.has("burst") || ONLY.has("server"))) kept.set(n, ds);
        else fs.rmSync(ds.home, { recursive: true, force: true });
      }
    }
    console.log(`\nDatasets (synthetic ~/.claude/projects; "real" profile = this machine's ratios: ~20 ids per file, 40 % subagent files, 2 entries per id, ~8 other lines of ~6 KB per id):\n${described.join("\n")}`);
    if (wantFirst) table("First import (fresh server, no offsets): one `--hook`", IMPORT_COLUMNS, first);
    if (wantSteady) {
      table("Steady state: `--hook` with no new data (offsets match every file)", IMPORT_COLUMNS, idle);
      table("Steady state: `--hook` with 5 new messages in 3 files", IMPORT_COLUMNS, few);
    }
  }

  if (ONLY.has("xl")) {
    const ds = makeHistory("compact-100k", 100000, "compact");
    try {
      console.log(`\nLarge history: ${describe(ds)}`);
      const reps = Math.min(REPS, 3);
      const imp = await firstImport(ds, reps);
      table(`First import of ${ds.ids.toLocaleString("en")} ids (compact profile, ${reps} reps)`, IMPORT_COLUMNS, [["first import", imp]]);
      const s = await steadyState(ds, reps);
      table(`Steady state with ${ds.ids.toLocaleString("en")} ids in ${ds.files.length.toLocaleString("en")} files (${reps} reps)`, IMPORT_COLUMNS, [["no new data", s.idle], ["5 new messages", s.few]]);
    } finally { fs.rmSync(ds.home, { recursive: true, force: true }); }
  }

  if (ONLY.has("single")) {
    const ds = makeHistory("single", 4000, "real", { single: true });
    try {
      const reps = Math.min(REPS, 3);
      table(`One ${mb(ds.bytes)} MB transcript (${ds.ids} ids, 1 file), first import (${reps} reps)`, IMPORT_COLUMNS, [["single file", await firstImport(ds, reps)]]);
    } finally { fs.rmSync(ds.home, { recursive: true, force: true }); }
  }

  if (ONLY.has("status")) await statusScenarios();
  if (ONLY.has("burst") || ONLY.has("server")) {
    const ds = kept.get(1000) ?? makeHistory("real-1000", 1000, "real");
    kept.set(1000, ds);
    if (ONLY.has("burst")) await burstScenarios(ds);
    if (ONLY.has("server")) await serverScenarios(ds);
  }
  for (const ds of kept.values()) fs.rmSync(ds.home, { recursive: true, force: true });

  console.log(`\n(total benchmark time ${((Date.now() - t0) / 60000).toFixed(1)} min)`);
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(results, null, 1));
}

async function statusScenarios() {
  const home = fs.mkdtempSync(path.join(BENCH_DIR, "bench-status-"));
  try {
    await withServer(async ({ key, proxy }) => {
      const env = collector(home, proxy, key);
      const net = (from: number) => proxy.hits.slice(from);
      // One call at a time: unchanged values (posted once, then held back for 5 minutes) and values that change every call.
      const unchanged: Sample[] = [], changing: Sample[] = [];
      let from = proxy.hits.length;
      await meter(STATUS, env, { stdin: statusJson("sess-0", 10) }); // first post
      for (let r = 0; r < REPS; r++) {
        from = proxy.hits.length;
        unchanged.push(sample(await meter(STATUS, env, { stdin: statusJson("sess-0", 10) }), net(from)));
      }
      for (let r = 0; r < REPS; r++) {
        from = proxy.hits.length;
        changing.push(sample(await meter(STATUS, env, { stdin: statusJson("sess-0", 20 + r) }), net(from)));
      }
      table("statusLine, one call at a time", IMPORT_COLUMNS.filter((c) => !["read_mb", "write_mb"].includes(c.key)).concat([{ title: "read MB", key: "read_mb" }]),
        [["unchanged values (held back)", unchanged], ["values change every call", changing]]);
      // Contention: Claude Code redraws the status line several times a second while it works.
      const bursts: [string, Sample[]][] = [];
      for (const [label, calls, every, sessions] of [["100 calls, 10/s, 1 session", 100, 100, 1], ["100 calls, 10/s, 5 sessions", 100, 100, 5], ["300 calls, 20/s, 1 session (15 s)", 300, 50, 1]] as [string, number, number, number][]) {
        const runs: Sample[] = [];
        for (let r = 0; r < Math.min(REPS, 3); r++) {
          const seq = Array.from({ length: calls }, (_, i) => statusJson(`sess-${i % sessions}`, 30 + ((i * 7 + r) % 60) + (i % 3) / 10));
          from = proxy.hits.length;
          runs.push(sample(await meter(STATUS, env, { burst: calls, intervalMs: every, stdinSequence: seq }), net(from)));
        }
        bursts.push([label, runs]);
      }
      table("statusLine bursts (values change on every call: the worst case)", BURST_COLUMNS, bursts);
    });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

async function burstScenarios(ds: Dataset) {
  await withServer(async ({ key, proxy, events }) => {
    wipeCache(ds.home);
    const env = collector(ds.home, proxy, key);
    await meter(HOOK, env, { stdin: HOOK_JSON });
    check((await events()).events === ds.ids, "burst import");
    const rows: [string, Sample[]][] = [];
    for (const [label, hooks, every, withData] of [
      ["50 hooks, 50/s, nothing new", 50, 20, false],
      ["200 hooks, 50/s, nothing new", 200, 20, false],
      ["100 hooks, 10/s, a message every 5th hook", 100, 100, true],
    ] as [string, number, number, boolean][]) {
      const runs: Sample[] = [];
      for (let r = 0; r < Math.min(REPS, 3); r++) {
        const from = proxy.hits.length;
        let writer: NodeJS.Timeout | undefined;
        if (withData) writer = setInterval(() => append(ds, 1), every * 5);
        try { runs.push(sample(await meter(HOOK, env, { burst: hooks, intervalMs: every, stdin: HOOK_JSON }), proxy.hits.slice(from))); }
        finally { if (writer) clearInterval(writer); }
      }
      rows.push([label, runs]);
    }
    const final = await events();
    // The last appended messages may still wait for the next hook: send them, then everything must be there.
    await meter(HOOK, env, { stdin: HOOK_JSON });
    const stats = await events();
    check(stats.events === ds.ids && stats.total_tokens === ds.tokens, `burst stored ${stats.events}/${ds.ids} (was ${final.events})`);
    table(`Concurrent hooks (PostToolUse bursts), ${ds.ids.toLocaleString("en")}-id history, ${Math.min(REPS, 3)} reps`, BURST_COLUMNS, rows);
  });
}

async function serverScenarios(ds: Dataset) {
  const reps = Math.min(REPS, 3);
  const burst = { burst: 20, intervalMs: 100, stdin: HOOK_JSON };
  const rows: [string, Sample[]][] = [];
  const mid: [string, Sample[]][] = [];
  const modes: [string, Mode, number][] = [
    ["server down (connection refused)", { kind: "down" }, REPS],
    ["HTTP 503", { kind: "status", code: 503 }, REPS],
    ["HTTP 429, Retry-After: 60", { kind: "status", code: 429, retryAfter: 60 }, REPS],
    ["HTTP 426 (collector too old)", { kind: "status", code: 426 }, REPS],
    ["slow server (3 s per request)", { kind: "forward", delayMs: 3000 }, reps],
    ["hung server (never answers; 60 s timeout)", { kind: "hang" }, 1],
  ];
  await withServer(async ({ key, proxy, events }) => {
    for (const [label, mode, n] of modes) {
      const single: Sample[] = [], bursts: Sample[] = [];
      for (let r = 0; r < n; r++) {
        wipeCache(ds.home);
        await proxy.set(mode);
        const env = collector(ds.home, proxy, key);
        let from = proxy.hits.length;
        if (mode.kind !== "hang") single.push(sample(await meter(HOOK, env, { stdin: HOOK_JSON }), proxy.hits.slice(from)));
        from = proxy.hits.length;
        bursts.push(sample(await meter(HOOK, env, burst), proxy.hits.slice(from)));
        if (mode.kind !== "forward") check(!fs.existsSync(path.join(cache(ds.home), "offsets.json")), `${label}: offsets moved while the server refused`);
        await proxy.set({ kind: "forward" });
      }
      if (single.length) rows.push([`${label}: 1 hook`, single]);
      rows.push([`${label}: 20 hooks in 2 s`, bursts]);
    }
    // Recovery: the server is back, one hook sends everything, once.
    wipeCache(ds.home);
    await meter(HOOK, collector(ds.home, proxy, key), { stdin: HOOK_JSON });
    const stats = await events();
    check(stats.events === ds.ids && stats.total_tokens === ds.tokens, `recovery stored ${stats.events}/${ds.ids}`);
  });
  table(`Slow, refusing or unavailable server, ${ds.ids.toLocaleString("en")}-id history (3 requests per full pass; a fresh cache per rep)`, [...BURST_COLUMNS, { title: "worker CPU s", key: "worker_cpu_ms", scale: 0.001 }], rows);

  // A refusal in the middle of a long import: what is kept, what is sent again.
  const big = makeHistory("compact-10k", 10000, "compact");
  try {
    await withServer(async ({ key, proxy, events }) => {
      const env = collector(big.home, proxy, key);
      const passes: Sample[] = [];
      proxy.resetAccepted();
      await proxy.set({ kind: "failAfter", ok: 10, code: 429 });
      let from = proxy.hits.length;
      passes.push(sample(await meter(HOOK, env, { stdin: HOOK_JSON }), proxy.hits.slice(from)));
      const stored = (await events()).events;
      await proxy.set({ kind: "forward" });
      // As if the wait after the refusal were over (collector 6 and later).
      fs.rmSync(path.join(cache(big.home), "claude-code-retry.json"), { force: true });
      from = proxy.hits.length;
      passes.push(sample(await meter(HOOK, env, { stdin: HOOK_JSON }), proxy.hits.slice(from)));
      const stats = await events();
      check(stats.events === big.ids && stats.total_tokens === big.tokens, "mid-import recovery");
      mid.push([`pass 1: refused (429) after 10 of 25 batches; ${stored.toLocaleString("en")} ids stored`, [passes[0]]]);
      mid.push([`pass 2: server back; ${stats.events.toLocaleString("en")} ids stored`, [passes[1]]]);
    });
    table(`Refusal in the middle of a ${big.ids.toLocaleString("en")}-id import (25 batches of 400; one pass each)`, IMPORT_COLUMNS.concat([{ title: "refused", key: "refused" }]), mid);
  } finally { fs.rmSync(big.home, { recursive: true, force: true }); }
}

await main();
