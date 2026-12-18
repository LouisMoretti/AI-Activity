// LiteLLM's community model price list mapped to the fallback pricing
// catalog (shared/pricing.ts, issue #268): pure parsing only, so the
// server's download cache (server/lib/litellm.ts) and the pricing drift
// check (shared/pricing-drift.ts, issue #273) share one mapping.
import { MAX_RATE, priceModelId, type Catalog, type PriceEntry, type Rates, type TierRates } from "./pricing.ts";

export const DEFAULT_LITELLM_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
/** Text model modes; image, audio and embedding prices are not per text token. */
const MODES = new Set(["chat", "responses", "completion"]);
/** Per-token costs beyond the priority file's MAX_RATE are taken for a mistake. */
const MAX_COST = MAX_RATE / 1e6;

/** LiteLLM's provider names for a provider id as tools store it (provider/model). */
const PROVIDER_NAMES: Record<string, string[]> = {
  google: ["gemini", "vertex_ai-language-models"],
  "novita-ai": ["novita"],
  together: ["together_ai"],
  togetherai: ["together_ai"],
  fireworks: ["fireworks_ai"],
  "z-ai": ["zai"],
  zhipuai: ["zai"],
  moonshotai: ["moonshot"],
  "amazon-bedrock": ["bedrock_converse", "bedrock"],
  "google-vertex": ["vertex_ai-language-models"],
};
/** Provider and the LiteLLM provider names its own entries use. */
export const providerNames = (p: string) => [p, ...(PROVIDER_NAMES[p] ?? [])];

type Raw = Record<string, unknown>;
const cost = (raw: Raw, key: string): number | undefined => {
  const v = raw[key];
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_COST ? v * 1e6 : undefined;
};

/** One tier's rates from LiteLLM's field names (suffix: "", "_priority", "_above_272k_tokens", …). */
function ratesOf(raw: Raw, suffix: string, provider: string): Rates | null {
  const input = cost(raw, `input_cost_per_token${suffix}`);
  const output = cost(raw, `output_cost_per_token${suffix}`);
  if (input === undefined || output === undefined) return null;
  const r: Rates = { input, output };
  const read = cost(raw, `cache_read_input_token_cost${suffix}`);
  // OpenAI bills cache writes as input where no write rate is listed.
  const write = cost(raw, `cache_creation_input_token_cost${suffix}`) ??
    (provider === "openai" || provider === "azure" ? input : undefined);
  const write1h = suffix === "" ? cost(raw, "cache_creation_input_token_cost_above_1hr") : undefined;
  if (read !== undefined) r.cacheRead = read;
  if (write !== undefined) r.cacheWrite = write;
  if (write1h !== undefined) r.cacheWrite1h = write1h;
  return r;
}

/** A LiteLLM entry as a price entry, or null when it is not a priced text model. */
export function toEntry(key: string, raw: unknown): PriceEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Raw;
  const provider = typeof r.litellm_provider === "string" ? r.litellm_provider : "";
  if (!provider || (r.mode !== undefined && !MODES.has(String(r.mode)))) return null;
  const standard = ratesOf(r, "", provider);
  if (!standard) return null;
  // Every long-context threshold with its own input or output rate (Gemini:
  // above 128K and above 200K), ascending; the highest one a prompt exceeds
  // applies to the whole request. A level without both rates is unpriced,
  // never guessed.
  const above = [...new Set(Object.keys(r).flatMap((k) => /^(?:input|output)_cost_per_token_above_(\d+)k_tokens$/.exec(k)?.[1] ?? [])
    .map(Number))].filter((n) => n > 0).sort((a, b) => a - b);
  const tier = (suffix: string): TierRates | undefined => {
    const rates = ratesOf(r, suffix, provider);
    if (!rates) return undefined;
    return above.length ? { rates, long: above.map((n) => ratesOf(r, `_above_${n}k_tokens${suffix}`, provider)) } : { rates };
  };
  const entry: PriceEntry = {
    provider, models: [key], standard: tier("")!, source: `litellm:${key}`,
  };
  if (above.length) entry.longContextAbove = above.map((n) => n * 1000);
  const fast = tier("_priority");
  const flex = tier("_flex");
  if (fast) entry.fast = fast;
  if (flex) entry.flex = flex;
  return entry;
}

/** The catalog of a LiteLLM price list (entries by lowercase key). */
export function catalogOf(list: Record<string, unknown>): Catalog & { size: number } {
  const byKey = new Map<string, PriceEntry>();
  for (const [key, raw] of Object.entries(list)) {
    const entry = toEntry(key, raw);
    if (entry) byKey.set(key.toLowerCase(), entry);
  }
  const thresholds = [...new Set([...byKey.values()].flatMap((e) => e.longContextAbove ?? []))]
    .sort((a, b) => a - b);
  return {
    size: byKey.size,
    thresholds,
    // Only the provider's own rate: never another provider's price for the
    // same model name (a reseller's is not the provider's).
    find(provider, model) {
      if (!provider) return null;
      const names = providerNames(provider);
      for (const id of new Set([model.toLowerCase(), priceModelId(model)])) {
        for (const name of names) {
          const prefixed = byKey.get(`${name}/${id}`);
          if (prefixed && names.includes(prefixed.provider)) return prefixed;
        }
        const bare = byKey.get(id);
        if (bare && names.includes(bare.provider)) return bare;
      }
      return null;
    },
  };
}
