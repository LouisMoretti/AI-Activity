// FICTIONAL, deterministic demo dataset. Only shown at /demo, as the profile
// of a fictional user, and always labeled "Demonstration data". Never presented as a measurement.
import { addGroup, emptyValue, explainPrice, groupTokens, periodOf, PRICING_VERSION, type ApiValue, type PriceGroup } from "../../../shared/pricing.ts";
import { QUOTA_WINDOW_SEC } from "../../../shared/quota-pools.ts";
import { DEFAULT_ROWS, PANEL_OPTIONS, TOOLS, type HourBucket, type PanelRow, type Profile, type Tool } from "../../../shared/types.ts";
import { lastUtcDays, streaks, type DayPoint } from "./series.ts";
import {
  POOL_LABELS, toolsFor, WINDOW_LABELS, type DashboardVM, type FigureVM, type Provider,
  type QuotaPoolVM, type SessionVM, type ValueVM,
} from "./view-model.ts";

/**
 * The fictional user whose profile /demo shows. It lives only at /demo, never
 * under /u/, so no real account can be mistaken for it (or it for one).
 */
export const DEMO_PROFILE: Profile = { username: "demo", display_name: "Demo preview", avatar_url: null };

// Derived from TOOLS, leaving OpenCode out on purpose: the demo gives it a
// past conversation (sessions below) but no tokens today, so its card shows
// history without use today; the other tools carry the day series and totals.
type DemoTool = Exclude<Tool, "opencode">;
const DEMO_TOOLS = TOOLS.filter((t): t is DemoTool => t !== "opencode");
const MODELS: Record<DemoTool, [string, number][]> = {
  "claude-code": [["claude-opus-5-5", 0.7], ["claude-sonnet-5", 0.3]],
  codex: [["gpt-5-codex", 1]],
  cursor: [["composer-2.5", 1]],
  antigravity: [["gemini-3.5-flash", 0.7], ["claude-sonnet-5", 0.3]],
};

// Deterministic pseudo-activity, anchored on today so the calendar is full.
const days = lastUtcDays(364).map((day, i) => {
  const active = i >= 358 || (i > 200 ? ((i * 37) % 13) > 3 : ((i * 19) % 71) < 2);
  return {
    day,
    codex: active ? Math.round(((i * 7919) % 1600000) * (i > 290 ? 2 : 1)) : 0,
    "claude-code": active && i % 3 !== 0 ? Math.round((i * 3571) % 1200000) : 0,
    antigravity: active && i > 290 ? Math.round((i * 4567) % 900000) : 0,
    cursor: active && i > 310 ? Math.round((i * 6151) % 600000) : 0,
  };
});

function figure(tools: DemoTool[], pick: (t: DemoTool) => number): FigureVM {
  const byTool = tools.map((t) => ({ name: t, value: pick(t) })).filter((r) => r.value > 0);
  // A model can be used by more than one tool. Like the live API, combine
  // those values before rendering lists keyed by model name.
  const models = new Map<string, number>();
  for (const t of tools) {
    for (const [model, share] of MODELS[t]) {
      models.set(model, (models.get(model) ?? 0) + Math.round(pick(t) * share));
    }
  }
  const byModel = [...models].map(([name, value]) => ({ name, value }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value);
  return { value: byTool.reduce((a, r) => a + r.value, 0), byTool, byModel, byModelOthers: null };
}

// Fictional split of a tool's tokens into the categories prices tell apart
// (input, output, cache read, cache write), so /demo prices them like live data.
const MIX: Record<DemoTool, [number, number, number, number]> = {
  "claude-code": [0.02, 0.01, 0.9, 0.07],
  codex: [0.3, 0.02, 0.68, 0],
  cursor: [0.2, 0.05, 0.75, 0],
  antigravity: [0.3, 0.05, 0.65, 0],
};
const SESSION_MIX: Record<SessionVM["tool"], [number, number, number, number]> = {
  ...MIX,
  opencode: [0.3, 0.05, 0.65, 0],
};

/** The demo tokens of `pick`, priced with the same rules as live data (shared/pricing.ts). */
function valueFor(tools: DemoTool[], pick: (t: DemoTool) => number, at: number): ValueVM {
  const total = emptyValue();
  const byTool = new Map<string, ApiValue>();
  const byModel = new Map<string, ApiValue>();
  for (const t of tools) {
    for (const [model, share] of MODELS[t]) {
      const tokens = pick(t) * share;
      const [input, output, read, write] = MIX[t].map((f) => Math.round(tokens * f));
      const g: PriceGroup = {
        tool: t, model, service_tier: null, inference_geo: null, band: 0, period: periodOf(at),
        input, output, cache_read: read, cache_write: write, cache_write_1h: write, cache_write_unsplit: 0,
      };
      addGroup(total, g);
      for (const [m, key] of [[byTool, t], [byModel, model]] as const) {
        if (!m.has(key)) m.set(key, emptyValue());
        addGroup(m.get(key)!, g);
      }
    }
  }
  const rows = (m: Map<string, ApiValue>) => [...m].flatMap(([name, v]) => (v.usd === null ? [] : [{ name, value: v.usd }]))
    .sort((a, b) => b.value - a.value);
  return {
    usd: total.usd, pricedTokens: total.priced_tokens, unpricedTokens: total.unpriced_tokens,
    lowerBound: total.lower_bound, fallback: total.current_rate_fallback, unverified: total.unverified,
    byTool: rows(byTool), byModel: rows(byModel),
  };
}

// A pool's 5-hour and weekly windows: [% used, reset time] each.
function pool(label: string | null, five: [number, number], week: [number, number]): QuotaPoolVM {
  return {
    label,
    windows: [
      { label: WINDOW_LABELS.five_hour, pct: five[0], resetsAt: five[1], spanSec: QUOTA_WINDOW_SEC.five_hour },
      { label: WINDOW_LABELS.seven_day, pct: week[0], resetsAt: week[1], spanSec: QUOTA_WINDOW_SEC.seven_day },
    ],
  };
}

export function demoDashboard(provider: Provider): DashboardVM {
  const visible = toolsFor(provider);
  const tools = DEMO_TOOLS.filter((t) => visible.includes(t));
  const series: DayPoint[] = days.map((d) => ({ day: d.day, tokens: tools.reduce((a, t) => a + d[t], 0) }));
  const now = Math.floor(Date.now() / 1000);
  const last = days[days.length - 1];
  const week = series.slice(-7).reduce((a, d) => a + d.tokens, 0);

  const sessions: SessionVM[] = ([
    { tool: "claude-code", id: "demo-a1b2c3d4", model: "claude-opus-5-5", calls: 142, tokens: 18_400_000, lastActive: now - 90, context: { pct: 64, size: 200000 } },
    // calls stays 5 while last.cursor is nonzero by construction ((363*6151)%600000);
    // keep both in step if the cursor formula above ever yields 0.
    { tool: "cursor", id: "demo-cu1a2b3c", model: "composer-2.5", calls: 5, tokens: last.cursor, lastActive: now - 120, context: null },
    { tool: "antigravity", id: "demo-g7h8i9j0", model: "gemini-3.5-flash", calls: 24, tokens: 420_000, lastActive: now - 3 * 60, context: null },
    { tool: "codex", id: "demo-e5f6a7b8", model: "gpt-5-codex", calls: 57, tokens: 6_100_000, lastActive: now - 25 * 60, context: { pct: 29, size: 258000 } },
    { tool: "claude-code", id: "demo-c9d0e1f2", model: "claude-sonnet-5", calls: 12, tokens: 940_000, lastActive: now - 5 * 3600, context: null },
    { tool: "antigravity", id: "demo-k1l2m3n4", model: "claude-sonnet-5", calls: 9, tokens: 180_000, lastActive: now - 9 * 3600, context: null },
    { tool: "opencode", id: "demo-o5p6q7r8", model: "openai/gpt-5.2", calls: 18, tokens: 760_000, lastActive: now - 2 * 86400, context: null },
  ] satisfies Omit<SessionVM, "value" | "unpriced">[])
    .filter((s) => visible.includes(s.tool))
    .map((s) => {
      const [input, output, read, write] = SESSION_MIX[s.tool].map((f) => Math.round(s.tokens * f));
      const group: PriceGroup = {
        tool: s.tool, model: s.model, service_tier: null, inference_geo: null, band: 0, period: periodOf(s.lastActive),
        input, output, cache_read: read, cache_write: write, cache_write_1h: write, cache_write_unsplit: 0,
      };
      const value = emptyValue();
      if (groupTokens(group)) addGroup(value, group);
      const price = explainPrice(group);
      return { ...s, value, unpriced: price.ok ? [] : [{ model: s.model, reason: price.reason, tokens: groupTokens(group) }] };
    });

  return {
    demo: true,
    today: last.day,
    series,
    hasActivity: true,
    stats: {
      total: figure(tools, (t) => days.reduce((a, d) => a + d[t], 0)),
      today: figure(tools, (t) => last[t]),
      sessions: figure(tools, (t) => ({ "claude-code": 64, codex: 38, cursor: 12, antigravity: 18 })[t]),
      streak: streaks(series),
      value: {
        total: valueFor(tools, (t) => days.reduce((a, d) => a + d[t], 0), now),
        today: valueFor(tools, (t) => last[t], now),
        lastEventAt: now - 90,
        pricingVersion: PRICING_VERSION,
      },
    },
    tools: visible,
    claude: {
      tool: "claude-code",
      updatedAt: now - 40,
      pools: [pool(null, [72, now + 48 * 60], [86, now + 2 * 86400 + 5 * 3600])],
    },
    claudeActivity: {
      recent: sessions.filter((s) => s.tool === "claude-code"),
      today: { tokens: last["claude-code"], sessions: 1, calls: 142, models: 2, providers: null },
    },
    codex: {
      tool: "codex",
      updatedAt: now - 20 * 60,
      pools: [pool(null, [38, now + 2 * 3600 + 18 * 60], [64, now + 4 * 86400])],
    },
    codexActivity: {
      recent: sessions.filter((s) => s.tool === "codex"),
      today: { tokens: last.codex, sessions: 1, calls: 57, models: 1, providers: null },
    },
    cursor: {
      recent: sessions.filter((s) => s.tool === "cursor"),
      today: { tokens: last.cursor, sessions: 1, calls: 5, models: 1, providers: null },
    },
    // Exercise the state where history exists but the tool was not used today.
    opencode: {
      recent: sessions.filter((s) => s.tool === "opencode"),
      today: { tokens: 0, sessions: 0, calls: 0, models: 0, providers: 0 },
    },
    antigravity: {
      tool: "antigravity",
      updatedAt: now - 60,
      pools: [
        pool(POOL_LABELS.gemini, [42, now + 2 * 3600 + 40 * 60], [68, now + 3 * 86400 + 7 * 3600]),
        pool(POOL_LABELS["claude-gpt"], [19, now + 4 * 3600 + 10 * 60], [32, now + 5 * 86400]),
      ],
    },
    antigravityActivity: {
      recent: sessions.filter((s) => s.tool === "antigravity"),
      today: { tokens: last.antigravity, sessions: 1, calls: 24, models: 1, providers: null },
    },
    sessions,
    sessionsTotal: sessions.length,
    // Today's fictional tokens spread over the day, peaking at 14h.
    hours: { day: last.day, currentHour: 14, hours: tools.flatMap((t) => demoHours(t, last[t])) },
    // A fictional rank; the neighbour is named in words, never as a login
    // (any made-up login could be a real account).
    rank: {
      rank: 2, accounts: 5, tokens: week,
      neighbor: { name: "a fictional account", tokens: week + 34_000_000, direction: "behind" },
    },
  };
}

const HOUR_WEIGHTS = Array.from({ length: 24 }, (_, h) => (h === 14 ? 12 : h >= 8 && h <= 19 ? 4 : 1));
const HOUR_WEIGHT_SUM = HOUR_WEIGHTS.reduce((a, b) => a + b, 0);

/** A tool's fictional today split by hour; the hours add up to its today. */
function demoHours(tool: Tool, total: number): HourBucket[] {
  let used = 0;
  return HOUR_WEIGHTS.flatMap((weight, hour) => {
    const tokens = hour === 23 ? total - used : Math.floor((total * weight) / HOUR_WEIGHT_SUM);
    used += tokens;
    return tokens ? [{ hour, tool, tokens }] : [];
  });
}

/** /demo shows every panel: the default rows, then each remaining panel on its own row. */
export const DEMO_ROWS: PanelRow[] = [
  ...DEFAULT_ROWS,
  ...PANEL_OPTIONS
    .filter((o) => !DEFAULT_ROWS.some((r) => r.panels.some((p) => p.id === o.id && p.view === o.view)))
    .map((o): PanelRow => ({ ratio: "full", panels: [{ ...o }] })),
];
