// Pricing drift (issue #273): compares the verified rates in
// shared/pricing.json with LiteLLM's community price list (shared/litellm.ts)
// and lists new models of providers and model lines the file prices. It
// never edits the file: a person checks each provider's official page. Pure,
// so the weekly check (scripts/pricing-drift.ts) and its tests share it.
import { priceModelId, type PriceEntry, type PricingFile, type Rates } from "./pricing.ts";
import { catalogOf, providerNames, toEntry } from "./litellm.ts";

/**
 * Differences at or below this (USD per million tokens) are ignored:
 * LiteLLM stores per-token costs, whose conversion back multiplies the
 * floating-point noise, and rounds derived rates to cents (0.125 as 0.13).
 */
export const RATE_TOLERANCE = 0.005;
const EPS = 1e-9;

/** LiteLLM fields the mapping keeps; `fast` is its `_priority` tier. */
export const DRIFT_TIERS = ["standard", "fast", "flex"] as const;
export type DriftTier = (typeof DRIFT_TIERS)[number];
export const RATE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"] as const;
export type RateField = (typeof RATE_FIELDS)[number];

/** One field where the verified rate and LiteLLM differ (USD per million tokens). */
export interface RateDifference {
  provider: string;
  model: string;
  tier: DriftTier;
  field: RateField;
  /** Long-context threshold (tokens) whose rates these are; null: the tier's standard rates. */
  above: number | null;
  /** null: the priority file publishes no rate there (a long-context `null`). */
  priority: number | null;
  litellm: number;
  /** Official page of the priority entry. */
  source: string;
  /** The LiteLLM key the rate came from. */
  litellmKey: string;
}

/** Long-context thresholds (tokens) both sides publish, where the lists differ. */
export interface ThresholdDifference {
  provider: string;
  model: string;
  priority: number[];
  litellm: number[];
  source: string;
  litellmKey: string;
}

/** A model LiteLLM lists for a provider and line the priority file prices, that the file does not price yet. */
export interface NewModel {
  provider: string;
  model: string;
  litellmKey: string;
  /** The provider's official pricing page in the priority file, when it has one. */
  providerSource: string | null;
  rates: Rates;
  longContextAbove: number[];
  /** Other tiers LiteLLM lists for it. */
  tiers: Exclude<DriftTier, "standard">[];
}

export interface PricingDrift {
  /** Priority models LiteLLM also lists under the same provider. */
  compared: number;
  differences: RateDifference[];
  thresholdDifferences: ThresholdDifference[];
  newModels: NewModel[];
  drift: boolean;
}

const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
const differs = (a: number, b: number) => Math.abs(a - b) > RATE_TOLERANCE + EPS;
const sameNumbers = (a: number[], b: number[]) => a.length === b.length && a.every((n, i) => n === b[i]);

/**
 * The model line a model id belongs to: `claude-opus-5-5` → `claude-opus`,
 * `claude-3-5-sonnet` → `claude-3-5`, `gpt-6.1-sol` → `gpt-6.1`,
 * `gpt-4o` → `gpt-4o`, `o4-mini` → `o4`.
 */
export function modelFamily(model: string): string {
  const id = priceModelId(model);
  if (id.startsWith("claude-")) {
    const m = /^claude-(\d+-\d+|[a-z]+)-/.exec(id);
    return m ? `claude-${m[1]}` : id;
  }
  const gpt = /^gpt-(\d+(?:\.\d+)?)(?:-|$)/.exec(id);
  if (gpt) return `gpt-${gpt[1]}`;
  const o = /^(o\d+)(?:-|$)/.exec(id);
  if (o) return o[1];
  return id.split("-").slice(0, 2).join("-");
}

/** Families a new model may belong to: its own, plus the major line for a minor GPT version (`gpt-6.2` → `gpt-6`). */
function candidateFamilies(id: string): string[] {
  const family = modelFamily(id);
  const gpt = /^(gpt-\d+)\.\d+$/.exec(family);
  return gpt ? [family, gpt[1]] : [family];
}

/** The model id within a provider's own LiteLLM keys (bare or `provider/`-prefixed), or null for another provider's. */
function ownModelId(provider: string, key: string, entry: PriceEntry): string | null {
  const names = providerNames(provider);
  if (!names.includes(entry.provider)) return null;
  const k = key.toLowerCase();
  const slash = k.indexOf("/");
  if (slash < 0) return k;
  const prefix = k.slice(0, slash);
  return names.includes(prefix) ? k.slice(slash + 1) : null;
}

/** The provider's official pricing page: the most frequent source among its priority entries. */
function providerPages(pricing: PricingFile): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const entry of pricing.prices) {
    const pages = counts.get(entry.provider) ?? new Map<string, number>();
    pages.set(entry.source, (pages.get(entry.source) ?? 0) + 1);
    counts.set(entry.provider, pages);
  }
  const out = new Map<string, string>();
  for (const [provider, pages] of counts) {
    let best: [string, number] | null = null;
    for (const page of [...pages.entries()].sort(([a], [b]) => cmp(a, b))) {
      if (!best || page[1] > best[1]) best = page;
    }
    if (best) out.set(provider, best[0]);
  }
  return out;
}

function pushRateDiffs(
  out: RateDifference[], entry: PriceEntry, model: string, tier: DriftTier,
  rates: Rates | null, litellmRates: Rates | null, above: number | null, litellmKey: string,
): void {
  if (!litellmRates) return;
  for (const field of RATE_FIELDS) {
    const l = litellmRates[field];
    if (l === undefined) continue;
    if (rates === null) {
      // The priority file marks this tier's long-context rate unpublished while LiteLLM lists one.
      out.push({
        provider: entry.provider, model, tier, field, above, priority: null, litellm: l, source: entry.source, litellmKey,
      });
      continue;
    }
    const p = rates[field];
    if (p !== undefined && differs(p, l)) {
      out.push({
        provider: entry.provider, model, tier, field, above, priority: p, litellm: l, source: entry.source, litellmKey,
      });
    }
  }
}

/** The entry pricing each model on a UTC day (YYYY-MM-DD), else its oldest: LiteLLM lists current rates only. */
function entriesInEffect(pricing: PricingFile, day: string): { entry: PriceEntry; model: string }[] {
  const current = new Map<string, { entry: PriceEntry; model: string }>();
  const applies = (e: PriceEntry) => (e.from ?? "") <= day;
  for (const entry of pricing.prices) {
    for (const model of entry.models) {
      const key = `${entry.provider}/${model}`;
      const prev = current.get(key)?.entry;
      const later = prev !== undefined && (entry.from ?? "") > (prev.from ?? "");
      // Among the entries in effect the latest wins; among future ones the first to come.
      const better = !prev || (applies(entry) ? !applies(prev) || later : !applies(prev) && !later);
      if (better) current.set(key, { entry, model });
    }
  }
  return [...current.values()];
}

/**
 * Compares every priority rate in effect on `day` (default: today, UTC) that
 * LiteLLM also lists (same provider and model; past and announced rates are
 * left out), and finds new models in the model lines the file prices. Only
 * fields both sides publish are compared; a value LiteLLM lacks is never
 * taken for a difference.
 */
export function comparePricing(
  pricing: PricingFile, list: Record<string, unknown>, day = new Date().toISOString().slice(0, 10),
): PricingDrift {
  const catalog = catalogOf(list);
  const differences: RateDifference[] = [];
  const thresholdDifferences: ThresholdDifference[] = [];
  const newModels: NewModel[] = [];
  let compared = 0;

  for (const { entry, model } of entriesInEffect(pricing, day)) {
    const listed = catalog.find(entry.provider, model);
    if (!listed) continue;
    compared++;
    const litellmKey = listed.source.startsWith("litellm:") ? listed.source.slice("litellm:".length) : listed.source;
    const pAbove = entry.longContextAbove ?? [];
    const lAbove = listed.longContextAbove ?? [];
    if (lAbove.length && !sameNumbers(pAbove, lAbove)) {
      thresholdDifferences.push({
        provider: entry.provider, model, priority: [...pAbove], litellm: [...lAbove], source: entry.source, litellmKey,
      });
    }
    for (const tier of DRIFT_TIERS) {
      const pTier = entry[tier];
      const lTier = listed[tier];
      if (!pTier || !lTier) continue;
      pushRateDiffs(differences, entry, model, tier, pTier.rates, lTier.rates, null, litellmKey);
      // Long-context rates at each threshold both sides publish; a tier
      // LiteLLM has no long-context rates for is skipped, never guessed.
      if (!pTier.long || !lAbove.length) continue;
      for (const threshold of pAbove) {
        const li = lAbove.indexOf(threshold);
        if (li < 0) continue;
        const lRates = lTier.long?.[li] ?? null;
        if (!lRates) continue;
        pushRateDiffs(differences, entry, model, tier, pTier.long[pAbove.indexOf(threshold)], lRates, threshold, litellmKey);
      }
    }
  }

  // New models: LiteLLM's own entries for a provider the file prices, in a
  // line the file prices, whose normalized id neither the file nor an alias covers.
  const covered = new Set<string>();
  for (const entry of pricing.prices) for (const model of entry.models) covered.add(`${entry.provider}/${model}`);
  for (const alias of pricing.aliases) {
    for (const ref of [alias.model, alias.price_as]) {
      const slash = ref.indexOf("/");
      if (slash > 0) covered.add(`${ref.slice(0, slash).toLowerCase()}/${priceModelId(ref.slice(slash + 1))}`);
    }
  }
  const families = new Map<string, Set<string>>();
  for (const entry of pricing.prices) {
    const set = families.get(entry.provider) ?? new Set<string>();
    for (const model of entry.models) set.add(modelFamily(model));
    families.set(entry.provider, set);
  }
  const selected = new Map<string, { provider: string; model: string; key: string; entry: PriceEntry; prefixed: boolean }>();
  for (const key of Object.keys(list).sort()) {
    const entry = toEntry(key, list[key]);
    if (!entry) continue;
    for (const [provider, lines] of families) {
      const id = ownModelId(provider, key, entry);
      if (!id) continue;
      const model = priceModelId(id);
      if (!model || covered.has(`${provider}/${model}`) || covered.has(`${provider}/${id}`)) continue;
      if (!candidateFamilies(model).some((f) => lines.has(f))) continue;
      const k = `${provider}/${model}`;
      const prev = selected.get(k);
      // Sorted keys: the first wins, except a provider-prefixed key over a bare one (as catalog.find).
      const prefixed = key.includes("/");
      if (!prev || (prefixed && !prev.prefixed)) {
        selected.set(k, { provider, model, key, entry, prefixed });
      }
    }
  }
  const pages = providerPages(pricing);
  for (const c of [...selected.values()].sort((a, b) => cmp(a.provider, b.provider) || cmp(a.model, b.model))) {
    newModels.push({
      provider: c.provider,
      model: c.model,
      litellmKey: c.key,
      providerSource: pages.get(c.provider) ?? null,
      rates: c.entry.standard.rates,
      longContextAbove: [...(c.entry.longContextAbove ?? [])],
      tiers: DRIFT_TIERS.filter((t): t is Exclude<DriftTier, "standard"> => t !== "standard" && Boolean(c.entry[t])),
    });
  }

  const tierOrder = (t: DriftTier) => DRIFT_TIERS.indexOf(t);
  const fieldOrder = (f: RateField) => RATE_FIELDS.indexOf(f);
  differences.sort((a, b) => cmp(a.provider, b.provider) || cmp(a.model, b.model) ||
    tierOrder(a.tier) - tierOrder(b.tier) || (a.above ?? 0) - (b.above ?? 0) || fieldOrder(a.field) - fieldOrder(b.field));
  thresholdDifferences.sort((a, b) => cmp(a.provider, b.provider) || cmp(a.model, b.model));
  return {
    compared,
    differences,
    thresholdDifferences,
    newModels,
    drift: differences.length > 0 || thresholdDifferences.length > 0 || newModels.length > 0,
  };
}

const FIELD_LABELS: Record<RateField, string> = {
  input: "input", output: "output", cacheRead: "cache read", cacheWrite: "cache write", cacheWrite1h: "1-hour cache write",
};

const fmtRate = (v: number | null) => (v === null ? "—" : String(Number(v.toFixed(6))));
const fmtCount = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const code = (s: string) => `\`${s}\``;

/** The Markdown report: deterministic, for the GitHub issue body (never edits the file). */
export function formatDriftReport(drift: PricingDrift, pricingVersion: string): string {
  const differing = new Set([
    ...drift.differences.map((d) => `${d.provider}/${d.model}`),
    ...drift.thresholdDifferences.map((d) => `${d.provider}/${d.model}`),
  ]).size;
  const lines: string[] = [
    "## Pricing drift: verified rates vs LiteLLM", "",
    `Compared \`shared/pricing.json\` (version \`${pricingVersion}\`) with LiteLLM's price list — ` +
      `${drift.compared} models priced in both, ${differing} with rate or threshold differences, ` +
      `${drift.newModels.length} new models in the priced lines.`,
    "",
  ];
  if (!drift.drift) {
    lines.push("No drift: every compared rate matches LiteLLM within $0.005 and no new model was found.");
    return lines.join("\n") + "\n";
  }
  lines.push(
    "Rates are USD per million tokens. Differences of $0.005 or less are ignored (LiteLLM stores per-token " +
      "costs and rounds derived rates to cents). This check never edits `shared/pricing.json`: check each " +
      "official page before changing a verified rate.",
    "",
  );

  if (drift.differences.length) {
    lines.push("### Rate differences", "", "| Model | Tier | Field | Above | `shared/pricing.json` | LiteLLM | Official page |",
      "| --- | --- | --- | --- | --- | --- | --- |");
    for (const d of drift.differences) {
      lines.push(`| ${code(`${d.provider}/${d.model}`)} | ${d.tier} | ${FIELD_LABELS[d.field]} | ` +
        `${d.above === null ? "—" : fmtCount(d.above)} | ${fmtRate(d.priority)} | ${fmtRate(d.litellm)} | ${d.source} |`);
    }
    lines.push("");
  }

  if (drift.thresholdDifferences.length) {
    lines.push("### Long-context thresholds", "", "| Model | `shared/pricing.json` | LiteLLM | Official page |",
      "| --- | --- | --- | --- |");
    for (const d of drift.thresholdDifferences) {
      const list = (ns: number[]) => (ns.length ? ns.map(fmtCount).join(", ") : "—");
      lines.push(`| ${code(`${d.provider}/${d.model}`)} | ${list(d.priority)} | ${list(d.litellm)} | ${d.source} |`);
    }
    lines.push("");
  }

  if (drift.newModels.length) {
    lines.push("### New models", "",
      "Models LiteLLM lists for a provider and model line `shared/pricing.json` already prices, that the file " +
        "does not price yet (dated snapshots merged into their base id; price a model only after checking the " +
        "official page).", "");
    const pages = new Map<string, string>();
    for (const n of drift.newModels) if (n.providerSource && !pages.has(n.provider)) pages.set(n.provider, n.providerSource);
    if (pages.size) {
      lines.push("Provider pricing pages: " + [...pages].sort(([a], [b]) => cmp(a, b)).map(([p, url]) => `${code(p)} ${url}`).join("; ") + ".", "");
    }
    lines.push(
      "| Provider | Model | Input | Output | Cache read | Cache write | 1-hour write | Long context above | Other tiers |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const n of drift.newModels) {
      const r = n.rates;
      lines.push(`| ${n.provider} | ${code(n.model)} | ${fmtRate(r.input)} | ${fmtRate(r.output)} | ${fmtRate(r.cacheRead ?? null)} | ` +
        `${fmtRate(r.cacheWrite ?? null)} | ${fmtRate(r.cacheWrite1h ?? null)} | ` +
        `${n.longContextAbove.length ? n.longContextAbove.map(fmtCount).join(", ") : "—"} | ` +
        `${n.tiers.length ? n.tiers.join(", ") : "—"} |`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}
