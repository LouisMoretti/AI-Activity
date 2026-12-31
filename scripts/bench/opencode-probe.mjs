// Child process of scripts/bench/opencode.ts: runs inside the JavaScript
// runtime that hosts OpenCode's plugin (Node, or Bun when installed) and prints
// one JSON line: what collectors/opencode-plugin.js costs that process. Plain
// JavaScript so that both runtimes run it unchanged; the configuration is the
// first argument (JSON).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const cfg = JSON.parse(process.argv[2]);
const MB = 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ballast = cfg.ballastMB ? Buffer.alloc(cfg.ballastMB * MB, 1) : null; // resident memory the spawn has to account for
const lines = (kind) => (fs.existsSync(cfg.log) ? fs.readFileSync(cfg.log, "utf8").split("\n").filter((l) => l.startsWith(kind)) : []);
const idleEvent = { event: { type: "session.idle", properties: { sessionID: "ses_x" } } };
const out = { runtime: typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}` };
/** The plugin's OpenCode 1 entry (a named export up to version 4). */
const load = async (i) => {
  const plugin = await import(`${pathToFileURL(cfg.plugin).href}?i=${i}`);
  return (plugin.default?.server ?? plugin.AIActivity)({});
};
/** Waits until n runs of the stub started and ended, then a moment for the plugin's own exit handler. */
const settle = async (n) => {
  for (let i = 0; i < 400 && (lines("start").length < n || lines("end").length < n); i++) await sleep(10);
  await sleep(40);
};

if (cfg.mode === "cost") {
  const init = [];
  const idle = [];
  const coalesced = [];
  let n = 0;
  for (let i = 0; i < cfg.samples; i++) {
    const t = performance.now();
    const pending = load(i); // runs synchronously up to the spawn
    init.push(performance.now() - t);
    const hooks = await pending;
    await settle(++n);
    const t2 = performance.now();
    const p2 = hooks.event(idleEvent);
    idle.push(performance.now() - t2);
    await p2;
    await settle(++n);
  }
  // A trigger while a run is active (the stub sleeps): only sets a flag.
  process.env.PROBE_NAP = "0.4";
  const hooks = await load(-1);
  for (let i = 0; i < cfg.samples * 20; i++) {
    const t = performance.now();
    const p = hooks.event(idleEvent);
    coalesced.push(performance.now() - t);
    await p;
  }
  await settle(n + 2);
  const t = performance.now();
  const p = hooks.event({ event: { type: "message.updated" } });
  out.other = performance.now() - t;
  await p;
  Object.assign(out, { init, idle, coalesced });
} else if (cfg.mode === "burst") {
  process.env.PROBE_NAP = "0.3";
  const hooks = await load(0);
  const costs = [];
  for (let i = 0; i < cfg.events; i++) {
    const t = performance.now();
    const p = hooks.event(idleEvent);
    costs.push(performance.now() - t);
    await p;
  }
  await sleep(1500); // the coalesced run
  await settle(lines("start").length);
  const events = fs.readFileSync(cfg.log, "utf8").trim().split("\n").map((l) => l.split(" ")).map(([k, , t]) => [k, Number(t)]).sort((a, b) => a[1] - b[1]);
  let live = 0;
  let peak = 0;
  for (const [k] of events) {
    live += k === "start" ? 1 : -1;
    peak = Math.max(peak, live);
  }
  Object.assign(out, { runs: lines("start").length, peakConcurrent: peak, costs });
} else {
  // The real collector, started by the plugin, against whatever the server does: count its live processes.
  const hooks = await load(0);
  let peak = 0;
  const end = performance.now() + cfg.events * cfg.intervalMs;
  while (performance.now() < end) {
    void hooks.event(idleEvent);
    const ps = spawnSync("ps", ["-Aww", "-o", "args="], { encoding: "utf8" }).stdout.split("\n");
    peak = Math.max(peak, ps.filter((l) => l.includes(cfg.marker) && !l.includes("opencode-probe")).length);
    await sleep(cfg.intervalMs);
  }
  out.peakProcesses = peak;
}
void ballast;
console.log(JSON.stringify(out));
