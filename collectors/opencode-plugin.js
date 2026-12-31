// AI Activity trigger for OpenCode (see README.md, "Send OpenCode usage").
// Copied to ~/.config/opencode/plugins/ai-activity.js: runs the collector
// (../ai-activity-opencode.py, next to the plugins folder) when OpenCode
// starts and whenever a session finishes a turn. The collector reads OpenCode's
// own database, which is the durable record: nothing is queued here.
// One default export for both versions: OpenCode 1 (1.18 and newer) calls
// server(), OpenCode 2 calls setup().
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../ai-activity-opencode.py", import.meta.url));
// Windows installs Python as python.exe (python3 is at most a Store alias).
const PYTHON = process.platform === "win32" ? "python" : "python3";

// OpenCode 2 loads the plugin once per open project, in one process: they share this.
const state = (globalThis[Symbol.for("ai-activity.opencode")] ??= { running: false, again: false });

/** One detached run at a time; a turn that ends meanwhile runs it once more after. */
function collect() {
  if (state.running) {
    state.again = true;
    return;
  }
  state.running = true;
  const done = () => {
    state.running = false;
    if (state.again) {
      state.again = false;
      collect();
    }
  };
  try {
    const p = spawn(PYTHON, [SCRIPT], { detached: true, stdio: "ignore", windowsHide: true });
    p.on("exit", done);
    p.on("error", done); // no Python: never break OpenCode
    p.unref();
  } catch {
    done();
  }
}

/** OpenCode 2's end of a turn. It still declares `session.idle` but never sends it. */
const TURN_ENDS = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];

export default {
  id: "ai-activity",
  /** OpenCode 1. */
  server: async () => {
    collect();
    return {
      event: async ({ event }) => {
        if (event.type === "session.idle") collect();
      },
    };
  },
  /** OpenCode 2. Returns its cleanup. */
  setup: (ctx) => {
    collect();
    const stop = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: TURN_ENDS, signal: stop.signal })) {
          if (TURN_ENDS.includes(event.type)) collect();
        }
      } catch {
        // Never break OpenCode: the next start sends what is left.
      }
    })();
    return () => stop.abort();
  },
};
