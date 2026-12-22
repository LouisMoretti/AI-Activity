// API-equivalent value (shared/pricing.ts): published retail rates applied to
// measured token groups, with unpriced usage and assumptions flagged.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  contextBandOf, cursorModel, explainPrice, longContextThresholds, parsePricingFile, periodOf, priceGroup, priceModelId,
  PRICES, valueOf,
} from "../shared/pricing.ts";
import { catalogOf, toEntry } from "../server/lib/litellm.ts";
import { versionedCache } from "../server/lib/http.ts";

const M = 1_000_000;
/** A group with only the given counts; `at` dates it (pricing period). */
function group(over = {}, at = Date.parse("2026-10-01T00:00:00Z") / 1000) {
  return {
    tool: "claude-code", model: "claude-opus-5-5", service_tier: null, inference_geo: null, band: 0, period: periodOf(at),
    input: 0, output: 0, cache_read: 0, cache_write: 0, cache_write_1h: 0, cache_write_unsplit: 0, ...over,
  };
}
const usd = (over, at) => priceGroup(group(over, at))?.usd ?? null;
const close = (actual, expected) => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

describe("Anthropic rates", () => {
  test("each token category at its own rate, 1-hour writes at 2× input", () => {
    // Opus 5.5: $4 in, $20 out, reads 0.05×, 5-minute writes 1.25×, 1-hour writes 2×.
    close(usd({ input: M, output: M, cache_read: M, cache_write: 2 * M, cache_write_1h: M }), 4 + 20 + 0.2 + 5 + 8);
    const p = priceGroup(group({ cache_write: M, cache_write_1h: M }));
    assert.equal(p.lowerBound, false);
    assert.equal(p.fallback, false);
  });

  test("writes without a recorded duration: the 5-minute rate, flagged as a lower bound", () => {
    const p = priceGroup(group({ cache_write: M, cache_write_unsplit: M }));
    close(p.usd, 5);
    assert.equal(p.lowerBound, true);
  });

  test("dated model ids are priced like their alias; other ids stay unpriced", () => {
    assert.equal(priceModelId("claude-sonnet-4-5-20250929"), "claude-sonnet-4-5");
    assert.equal(priceModelId("gpt-5.4-2026-03-05"), "gpt-5.4");
    close(usd({ model: "claude-sonnet-4-5-20250929", input: M }), 3);
    assert.equal(usd({ model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", input: M }), null);
    assert.equal(usd({ model: "<synthetic>", input: M }), null);
    assert.equal(usd({ model: null, input: M }), null);
  });

  test("fast mode, US-only inference and long context where they are published", () => {
    close(usd({ service_tier: "fast", input: M, output: M }), 8 + 40);
    // No published fast rate for Opus 4.6 here: unpriced, not standard.
    assert.equal(usd({ model: "claude-opus-4-6", service_tier: "fast", input: M }), null);
    close(usd({ inference_geo: "us", input: M }), 4.4);
    close(usd({ inference_geo: "global", input: M }), 4);
    close(usd({ inference_geo: "not_available", input: M }), 4);
    // Claude 4.5 and earlier do not support inference_geo; unknown regions are unpriced.
    assert.equal(usd({ model: "claude-opus-4-5", inference_geo: "us", input: M }), null);
    assert.equal(usd({ inference_geo: "eu", input: M }), null);
    // Sonnet 4.5 above 200K prompt tokens: 2× input (and cache), 1.5× output for the whole request.
    const long = contextBandOf(250_000);
    close(usd({ model: "claude-sonnet-4-5", band: long, input: M, output: M, cache_read: M }), 6 + 22.5 + 0.6);
    close(usd({ model: "claude-sonnet-4-5", band: 0, input: M, output: M }), 3 + 15);
    // Claude 4.6 and later: standard rates across the full context.
    close(usd({ band: contextBandOf(900_000), input: M }), 4);
  });

  test("Sonnet 5.5's cache reads cost half from Oct 7: earlier usage keeps the launch rate (#357)", () => {
    const read = (model, day) => usd({ model, cache_read: M }, Date.parse(`${day}T12:00:00Z`) / 1000);
    close(read("claude-sonnet-5-5", "2026-10-06"), 0.2);
    close(read("claude-sonnet-5-5", "2026-10-07"), 0.1);
    close(read("claude-sonnet-5", "2026-10-07"), 0.2);
    assert.equal(priceGroup(group({ model: "claude-sonnet-5-5", input: M })).fallback, false);
  });

  test("Haiku 5.5 above 100K prompt tokens; Fable 5.2 fast mode with its cache multipliers (#357)", () => {
    const haiku = (prompt, over = {}) => usd({ model: "claude-haiku-5-5", band: contextBandOf(prompt), input: M, output: M, cache_read: M, ...over });
    close(haiku(100_000), 0.1 + 0.5 + 0.01);
    close(haiku(100_001), 0.5 + 2.5 + 0.05);
    close(haiku(300_000, { inference_geo: "us" }), (0.5 + 2.5 + 0.05) * 1.1);
    // Another model's threshold changes nothing for the others.
    close(usd({ band: contextBandOf(150_000), input: M }), 4);
    close(usd({ model: "claude-fable-5-2", service_tier: "fast", input: M, output: M, cache_read: M, cache_write: 2 * M, cache_write_1h: M }),
      16 + 80 + 0.4 + 20 + 32);
  });

  test("Opus 5.6 and Sonnet 5.6: every published rate since launch, no fast rate for Sonnet (#357)", () => {
    const launch = Date.parse("2026-12-21T12:00:00Z") / 1000;
    const all = { input: M, output: M, cache_read: M, cache_write: 2 * M, cache_write_1h: M };
    const opus = { model: "claude-opus-5-6", ...all };
    const sonnet = { model: "claude-sonnet-5-6", ...all };
    close(usd(opus, launch), 4 + 20 + 0.2 + 5 + 8);
    close(usd({ ...opus, service_tier: "fast" }, launch), 8 + 40 + 0.4 + 10 + 16);
    close(usd({ ...opus, inference_geo: "us" }, launch), (4 + 20 + 0.2 + 5 + 8) * 1.1);
    close(usd({ ...opus, band: contextBandOf(900_000) }, launch), 4 + 20 + 0.2 + 5 + 8);
    close(usd(sonnet, launch), 2 + 10 + 0.1 + 2.5 + 4);
    close(usd({ ...sonnet, inference_geo: "us" }, launch), (2 + 10 + 0.1 + 2.5 + 4) * 1.1);
    assert.equal(usd({ ...sonnet, service_tier: "fast" }, launch), null);
    assert.equal(priceGroup(group(sonnet, launch)).fallback, false);
  });

  test("a tier the tool never records as standard is unpriced", () => {
    assert.equal(usd({ service_tier: "priority", input: M }), null);
    close(usd({ service_tier: "standard", input: M }), 4);
  });
});

describe("OpenAI rates", () => {
  const codex = (over) => ({ tool: "codex", model: "gpt-6-sol", ...over });

  test("standard, long context above 272K, Fast (priority), Flex and Ultrafast", () => {
    close(usd(codex({ input: M, cache_read: M, cache_write: M, output: M })), 2 + 0.2 + 2.5 + 10);
    assert.equal(contextBandOf(250_000), 2);
    close(usd(codex({ band: contextBandOf(250_000), input: M })), 2); // above 200K, not above 272K
    close(usd(codex({ band: contextBandOf(300_000), input: M, output: M })), 4 + 15);
    close(usd(codex({ service_tier: "priority", input: M })), 4);
    close(usd(codex({ service_tier: "fast", input: M })), 4);
    close(usd(codex({ service_tier: "default", input: M })), 2);
    close(usd(codex({ service_tier: "flex", input: M })), 1);
    assert.equal(usd(codex({ service_tier: "ultrafast", input: M })), null);
    close(usd(codex({ model: "gpt-6-astra", service_tier: "ultrafast", output: M })), 300);
  });

  test("models without a cache-write rate bill writes as input; Fast long context unpublished is unpriced", () => {
    close(usd(codex({ model: "gpt-5.5", cache_write: M })), 5);
    assert.equal(priceGroup(group(codex({ model: "gpt-5.5", cache_write: M, cache_write_unsplit: M }))).lowerBound, false);
    assert.equal(usd(codex({ model: "gpt-5.5", service_tier: "priority", band: contextBandOf(300_000), input: M })), null);
    close(usd(codex({ model: "gpt-5.5", service_tier: "priority", input: M })), 12.5);
  });

  test("rates take effect on their day; older usage falls back to them, flagged", () => {
    const before = priceGroup(group(codex({ model: "gpt-5.6-sol", input: M }), Date.parse("2026-08-01T00:00:00Z") / 1000));
    close(before.usd, 4);
    assert.equal(before.fallback, true);
    const after = priceGroup(group(codex({ model: "gpt-5.6-sol", input: M }), Date.parse("2026-08-21T00:00:00Z") / 1000));
    assert.equal(after.fallback, false);
    // Luna's rates changed on Jul 30: the period from Aug 21 is covered too.
    assert.equal(priceGroup(group(codex({ model: "gpt-5.6-luna", input: M }), Date.parse("2026-09-01T00:00:00Z") / 1000)).fallback, false);
    assert.equal(priceGroup(group(codex({ model: "gpt-5.6-luna", input: M }), Date.parse("2026-07-29T00:00:00Z") / 1000)).fallback, true);
  });

  test("GPT-5.6 Sol's promotion ends after Nov 30: earlier usage keeps the promotional rates (#357)", () => {
    const at = (day) => Date.parse(`${day}T12:00:00Z`) / 1000;
    const all = { input: M, output: M, cache_read: M, cache_write: M };
    for (const model of ["gpt-5.6-sol", "gpt-5.6"]) {
      close(usd(codex({ model, ...all }), at("2026-11-30")), 4 + 20 + 0.4 + 5);
      close(usd(codex({ model, ...all }), at("2026-12-01")), 5 + 30 + 0.5 + 6.25);
      close(usd(codex({ model, ...all, service_tier: "priority" }), at("2026-12-01")), 10 + 60 + 1 + 12.5);
      close(usd(codex({ model, ...all, service_tier: "flex" }), at("2026-12-01")), 2.5 + 15 + 0.25 + 3.125);
      close(usd(codex({ model, ...all, band: contextBandOf(300_000) }), at("2026-12-01")), 10 + 45 + 1 + 12.5);
    }
  });

  test("GPT-6.2's promotional Ultrafast ends on Mar 1 2027, Standard unchanged (#357)", () => {
    const at = (day) => Date.parse(`${day}T12:00:00Z`) / 1000;
    for (const [model, now, later, standard] of [["gpt-6.2-astra", 24, 48, 8], ["gpt-6.2-sol", 6, 12, 2]]) {
      close(usd(codex({ model, service_tier: "ultrafast", input: M }), at("2027-02-28")), now);
      close(usd(codex({ model, service_tier: "ultrafast", input: M }), at("2027-03-01")), later);
      for (const day of ["2027-02-28", "2027-03-01"]) close(usd(codex({ model, input: M }), at(day)), standard);
    }
  });

  test("rates OpenAI does not publish stay unpriced: pro cache reads and long Flex, Astra 6.3 Flex (#357)", () => {
    close(usd(codex({ model: "gpt-5.5-pro", input: M, output: M })), 30 + 180);
    assert.equal(usd(codex({ model: "gpt-5.5-pro", input: M, cache_read: 1 })), null);
    assert.equal(usd(codex({ model: "gpt-5.5-pro", service_tier: "flex", band: contextBandOf(300_000), input: M })), null);
    close(usd(codex({ model: "gpt-5.4-pro", service_tier: "flex", band: contextBandOf(300_000), input: M })), 30);
    assert.equal(usd(codex({ model: "gpt-6.3-astra", service_tier: "flex", input: M })), null);
    close(usd(codex({ model: "gpt-6.1-terra", service_tier: "flex", input: M })), 0.5);
  });

  test("a model recorded with a non-OpenAI provider never gets OpenAI's verified rate (#279)", () => {
    assert.equal(usd(codex({ model: "gpt-5.4", input: M })), 2.5);
    assert.deepEqual(explainPrice(group(codex({ model: "azure/gpt-5.4", input: M }))), { ok: false, reason: "no known rate" });
  });

  test("subscription-only models and other providers' models are unpriced", () => {
    assert.equal(usd(codex({ model: "codex-auto-review", input: M })), null);
    assert.equal(usd(codex({ model: "gpt-5.3-codex-spark", input: M })), null);
    assert.equal(usd(codex({ model: "ollama/gpt-6-sol", input: M })), null);
    assert.equal(usd(codex({ model: "claude-opus-5-5", input: M })), null);
  });
});

test("a value adds priced groups and counts the rest apart; nothing priced is null, not $0", () => {
  const v = valueOf([group({ input: M }), group({ tool: "opencode", model: "agentrouter/glm-5.3", input: 300 }), group({ model: "mystery", output: 200 })]);
  close(v.usd, 4);
  assert.equal(v.priced_tokens, M);
  assert.equal(v.unpriced_tokens, 500);
  assert.deepEqual(valueOf([group({ tool: "cursor", model: "composer-2.5", input: 1 })]),
    { usd: null, priced_tokens: 0, unpriced_tokens: 1, lower_bound: false, current_rate_fallback: false, unverified: false });
  assert.equal(valueOf([]).usd, null);
});

test("every rate has an official https source and each model one rate per effective day", () => {
  const seen = new Set();
  for (const p of PRICES) {
    assert.match(p.source, /^https:\/\/(platform\.claude\.com|docs\.anthropic\.com|developers\.openai\.com|opencode\.ai)\//, p.models.join());
    for (const m of p.models) {
      assert.equal(m, priceModelId(m), `${m} is stored as looked up`);
      const key = `${p.provider}:${m}:${p.from ?? ""}`;
      assert.ok(!seen.has(key), `${key} listed twice`);
      seen.add(key);
    }
    for (const r of [p.standard.rates, ...(p.standard.long ?? [])].filter(Boolean)) {
      for (const n of Object.values(r)) assert.ok(Number.isFinite(n) && n >= 0, p.models.join());
    }
  }
});

describe("the priority file (shared/pricing.json)", () => {
  const file = () => JSON.parse(fs.readFileSync(new URL("../shared/pricing.json", import.meta.url), "utf8"));
  const broken = (edit) => { const f = file(); edit(f); return () => parsePricingFile(f); };

  test("the shipped file is valid", () => {
    assert.doesNotThrow(() => parsePricingFile(file()));
  });

  test("a bad edit is refused, so it fails the tests and the server's start", () => {
    assert.throws(broken((f) => { delete f.prices[0].source; }), /source/);
    assert.throws(broken((f) => { f.prices[0].source = "https://example.com/prices"; }), /official/);
    assert.throws(broken((f) => { f.prices[0].standard.rates.input = -1; }), /rate/);
    assert.throws(broken((f) => { f.prices[0].standard.rates.inputs = 1; }), /unknown rate/);
    assert.throws(broken((f) => { delete f.prices[0].standard.rates.output; }), /required/);
    assert.throws(broken((f) => { f.prices[0].models.push("Claude-Opus-9-20250101"); }), /looked up/);
    assert.throws(broken((f) => { f.prices.push(f.prices[0]); }), /twice/);
    assert.throws(broken((f) => { f.aliases.push({ model: "a/b", price_as: "a/b", note: "" }); }), /another model/);
    assert.throws(broken((f) => { f.aliases.push({ ...f.aliases[0] }); }), /aliased twice/);
    assert.throws(broken((f) => { f.prices[0].standard.long = [f.prices[0].standard.rates]; }), /longContextAbove/);
    assert.throws(broken((f) => { f.prices[0].longContextAbove = [200000]; }), /standard\.long is required/);
    // Every tier, not only standard: a Fast tier without long rates would price long Fast requests as short.
    assert.throws(broken((f) => { delete f.prices.find((p) => p.longContextAbove && p.fast).fast.long; }), /fast\.long is required/);
    // Thresholds are a list in ascending order, with one rate (or null) per threshold in every tier.
    assert.throws(broken((f) => { f.prices[0].longContextAbove = 200000; f.prices[0].standard.long = [null]; }), /ascending/);
    assert.throws(broken((f) => { f.prices[0].longContextAbove = [272000, 200000]; f.prices[0].standard.long = [null, null]; }), /ascending/);
    assert.throws(broken((f) => { f.prices[0].longContextAbove = [128000, 200000]; f.prices[0].standard.long = [null]; }), /one rate/);
    assert.throws(broken((f) => { f.prices[0].longContextAbove = [200000]; f.prices[0].standard.long = f.prices[0].standard.rates; }), /one rate/);
    assert.doesNotThrow(broken((f) => {
      f.prices[0].longContextAbove = [128000, 200000];
      f.prices[0].standard.long = [{ input: 1, output: 2 }, null];
    }));
    assert.throws(broken((f) => { f.aliases[0].price_as = "muse-spark-1.3-contributor"; }), /provider\/model/);
    assert.throws(broken((f) => { f.prices[0].standard.rates.output = 5000; }), /rate/);
  });

  test("every tool is priced when its model resolves to a known rate", () => {
    close(usd({ tool: "cursor", model: "claude-opus-5-5", input: M }), 4);
    close(usd({ tool: "antigravity", model: "claude-opus-5-5", input: M }), 4);
    close(usd({ tool: "opencode", model: "openai/gpt-6-sol", input: M }), 2);
    close(usd({ tool: "opencode", model: "anthropic/claude-sonnet-5", input: M }), 2);
    // A bare name nobody can attribute: no provider, no price.
    assert.deepEqual(explainPrice(group({ tool: "cursor", model: "composer-2.5", input: M })), { ok: false, reason: "provider unknown" });
  });
});

describe("the LiteLLM fallback (server/lib/litellm.ts)", () => {
  const e = (input, output, more = {}) => ({ litellm_provider: "meta", mode: "chat", input_cost_per_token: input / M, output_cost_per_token: output / M, ...more });
  const LIST = {
    sample_spec: { litellm_provider: "one of https://docs.litellm.ai/docs/providers", input_cost_per_token: 0 },
    "meta/muse-spark-1.3-contributor": e(0.1, 0.2, { cache_read_input_token_cost: 0.002 / M }),
    // A reseller's rate for the same model: never used for meta's.
    "openrouter/meta/muse-spark-1.3-contributor": e(9, 9, { litellm_provider: "openrouter" }),
    "novita/deepseek/deepseek-v4-flash": e(0.14, 0.28, { litellm_provider: "novita", cache_read_input_token_cost: 0.028 / M }),
    "zai/glm-5.3-flash": e(0.15, 0.5, { litellm_provider: "zai", cache_read_input_token_cost: 0.03 / M }),
    "gpt-9": e(1, 8, {
      litellm_provider: "openai", cache_read_input_token_cost: 0.1 / M,
      input_cost_per_token_priority: 2 / M, output_cost_per_token_priority: 16 / M,
      input_cost_per_token_above_272k_tokens: 2 / M, output_cost_per_token_above_272k_tokens: 12 / M,
    }),
    // Two long-context tiers on one model (#270), as LiteLLM lists Gemini's.
    "gemini/gemini-9-pro": e(1, 10, {
      litellm_provider: "gemini", cache_read_input_token_cost: 0.1 / M,
      input_cost_per_token_above_128k_tokens: 2 / M, output_cost_per_token_above_128k_tokens: 15 / M,
      cache_read_input_token_cost_above_128k_tokens: 0.2 / M,
      input_cost_per_token_above_200k_tokens: 4 / M, output_cost_per_token_above_200k_tokens: 20 / M,
      cache_read_input_token_cost_above_200k_tokens: 0.4 / M,
    }),
    // Its second tier has no output rate: requests above it are unpriced, not priced at the first tier.
    "gemini/gemini-9-flash": e(0.5, 3, {
      litellm_provider: "gemini",
      input_cost_per_token_above_128k_tokens: 1 / M, output_cost_per_token_above_128k_tokens: 6 / M,
      input_cost_per_token_above_200k_tokens: 2 / M,
    }),
    "claude-opus-5-5": e(40, 200, { litellm_provider: "anthropic" }), // the priority file wins
    // Fast mode the priority file has no rate for (Opus 4.6).
    "claude-opus-4-6": e(5, 25, { litellm_provider: "anthropic", input_cost_per_token_priority: 30 / M, output_cost_per_token_priority: 150 / M }),
    "claude-next": e(3, 15, { litellm_provider: "anthropic", cache_read_input_token_cost: 0.3 / M,
      cache_creation_input_token_cost: 3.75 / M, cache_creation_input_token_cost_above_1hr: 6 / M }),
    "no-cache-model": e(1, 2, { litellm_provider: "mistral" }),
    "dall-e-9": { litellm_provider: "openai", mode: "image_generation", input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
    "typo-model": e(1, 2, { litellm_provider: "mistral", input_cost_per_token: 5 }),
    "half-model": { litellm_provider: "mistral", mode: "chat", input_cost_per_token: 1e-6 },
  };
  const catalog = catalogOf(LIST);
  const priced = (over) => priceGroup(group(over), catalog);

  test("text models with input and output rates only, in USD per million tokens", () => {
    assert.equal(catalog.size, 11);
    assert.equal(toEntry("dall-e-9", LIST["dall-e-9"]), null);
    assert.equal(toEntry("typo-model", LIST["typo-model"]), null);
    assert.equal(toEntry("half-model", LIST["half-model"]), null);
    assert.deepEqual(toEntry("claude-next", LIST["claude-next"]).standard.rates,
      { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 });
    assert.deepEqual(catalog.thresholds, [128000, 200000, 272000]);
  });

  test("a LiteLLM tier missing a rate above a threshold is unpriced there, not priced at the tier below", () => {
    const flash = (prompt) => priced({ tool: "opencode", model: "google/gemini-9-flash", band: contextBandOf(prompt, catalog), input: M });
    close(flash(100_000).usd, 0.5);
    close(flash(150_000).usd, 1);
    assert.equal(flash(250_000), null);
    // A threshold LiteLLM gives only an output rate for is still found (and unpriced, its input rate missing).
    const entry = toEntry("x", e(1, 2, { litellm_provider: "gemini", output_cost_per_token_above_200k_tokens: 4 / M }));
    assert.deepEqual(entry.longContextAbove, [200000]);
    assert.deepEqual(entry.standard.long, [null]);
  });

  test("a catalog tier without long-context rates is unpriced above the threshold", () => {
    // gpt-9 has a long-context standard rate but no long-context priority rate.
    assert.equal(priced({ tool: "codex", model: "gpt-9", service_tier: "priority", band: contextBandOf(300_000, catalog), input: M }), null);
  });

  test("OpenCode's free Muse Spark is priced at Meta's contributor rate through its alias, unverified", () => {
    const g = { tool: "opencode", model: "opencode/muse-spark-1.3-contributor-free", input: M, output: M, cache_read: M };
    const p = priced(g);
    close(p.usd, 0.1 + 0.2 + 0.002);
    assert.equal(p.unverified, true);
    // OpenCode's stealth preview "Ox Alpha" is GLM-5.3-Flash: OpenCode Zen's own verified rate, no list needed.
    const ox = priceGroup(group({ tool: "opencode", model: "opencode/x-preview-f-free", input: M, output: M, cache_read: M }));
    close(ox.usd, 0.15 + 0.5 + 0.03);
    assert.equal(ox.unverified, false);
    // Without the list there is no rate: unpriced, never $0.
    assert.deepEqual(explainPrice(group(g)), { ok: false, reason: "no known rate" });
  });

  test("only the provider's own rate, under LiteLLM's provider names", () => {
    close(priced({ tool: "opencode", model: "novita-ai/deepseek/deepseek-v4-flash", input: M })?.usd ?? null, 0.14);
    close(priced({ tool: "opencode", model: "meta/muse-spark-1.3-contributor", input: M }).usd, 0.1);
    assert.equal(priced({ tool: "opencode", model: "agentrouter/muse-spark-1.3-contributor", input: M }), null);
    assert.equal(catalog.find(null, "gpt-9"), null);
  });

  test("tiers, long context and cache durations from LiteLLM's fields; the priority file first", () => {
    close(priced({ tool: "codex", model: "gpt-9", input: M, cache_read: M }).usd, 1.1);
    close(priced({ tool: "codex", model: "gpt-9", service_tier: "priority", input: M }).usd, 2);
    close(priced({ tool: "codex", model: "gpt-9", band: contextBandOf(300_000, catalog), output: M }).usd, 12);
    // OpenAI cache writes without a write rate are billed as input.
    close(priced({ tool: "codex", model: "gpt-9", cache_write: M }).usd, 1);
    close(priced({ model: "claude-next", cache_write: 2 * M, cache_write_1h: M }).usd, 3.75 + 6);
    const own = priced({ input: M });
    close(own.usd, 4);
    assert.equal(own.unverified, false);
  });

  test("a priority entry lacking a tier falls back to the list's entry for the same model, not to unpriced", () => {
    const fast = priced({ model: "claude-opus-4-6", service_tier: "fast", input: M });
    close(fast.usd, 30);
    assert.equal(fast.unverified, true);
    // The standard tier stays on the verified rate.
    const std = priced({ model: "claude-opus-4-6", input: M });
    close(std.usd, 5);
    assert.equal(std.unverified, false);
    // Without the list: unpriced, with the priority entry's reason.
    assert.deepEqual(explainPrice(group({ model: "claude-opus-4-6", service_tier: "fast", input: M })), { ok: false, reason: "no rate for the fast tier" });
  });

  test("a category with tokens but no rate leaves the group unpriced, with why", () => {
    assert.deepEqual(explainPrice(group({ tool: "opencode", model: "mistral/no-cache-model", input: M, cache_read: 1 }), catalog),
      { ok: false, reason: "no cache read rate" });
    close(priced({ tool: "opencode", model: "mistral/no-cache-model", input: M }).usd, 1);
  });
});

describe("several long-context tiers per model (#270)", () => {
  const catalog = catalogOf({
    "gemini/gemini-9-pro": {
      litellm_provider: "gemini", mode: "chat", input_cost_per_token: 1 / M, output_cost_per_token: 10 / M,
      cache_read_input_token_cost: 0.1 / M,
      input_cost_per_token_above_200k_tokens: 4 / M, output_cost_per_token_above_200k_tokens: 20 / M,
      cache_read_input_token_cost_above_200k_tokens: 0.4 / M,
      input_cost_per_token_above_128k_tokens: 2 / M, output_cost_per_token_above_128k_tokens: 15 / M,
      cache_read_input_token_cost_above_128k_tokens: 0.2 / M,
      input_cost_per_token_priority: 2 / M, output_cost_per_token_priority: 20 / M,
      input_cost_per_token_above_128k_tokens_priority: 4 / M, output_cost_per_token_above_128k_tokens_priority: 30 / M,
    },
  });
  /** A Gemini group whose requests' prompts (input + cache read + cache write) were `prompt` tokens. */
  const gemini = (prompt, over = {}) => group({
    tool: "opencode", model: "google/gemini-9-pro", band: contextBandOf(prompt, catalog), input: M, output: M, cache_read: M, ...over,
  });
  const value = (prompt, over) => priceGroup(gemini(prompt, over), catalog)?.usd ?? null;

  test("every threshold is kept, in ascending order, each with its own rates", () => {
    const entry = toEntry("gemini/gemini-9-pro", { litellm_provider: "gemini", mode: "chat",
      input_cost_per_token: 1 / M, output_cost_per_token: 10 / M,
      input_cost_per_token_above_200k_tokens: 4 / M, output_cost_per_token_above_200k_tokens: 20 / M,
      input_cost_per_token_above_128k_tokens: 2 / M, output_cost_per_token_above_128k_tokens: 15 / M });
    assert.deepEqual(entry.longContextAbove, [128000, 200000]);
    assert.deepEqual(entry.standard.long, [{ input: 2, output: 15 }, { input: 4, output: 20 }]);
    assert.deepEqual(catalog.thresholds, [128000, 200000]);
    // The SQL band counts the catalog's thresholds and the priority file's (100K, 200K, 272K) alike.
    assert.deepEqual(longContextThresholds(catalog), [100000, 128000, 200000, 272000]);
  });

  test("each request is priced at the highest tier its prompt exceeds, for the whole request", () => {
    close(value(100_000), 1 + 10 + 0.1);
    close(value(128_000), 1 + 10 + 0.1); // at the threshold, not above it
    close(value(150_000), 2 + 15 + 0.2);
    close(value(200_001), 4 + 20 + 0.4);
    // Above 272K (another model's threshold): still Gemini's top tier.
    close(value(900_000), 4 + 20 + 0.4);
  });

  test("a tier without a rate at that level is unpriced there, never priced at a lower one", () => {
    close(value(150_000, { service_tier: "priority", cache_read: 0 }), 4 + 30);
    assert.equal(value(250_000, { service_tier: "priority", cache_read: 0 }), null);
    assert.deepEqual(explainPrice(gemini(250_000, { service_tier: "priority", cache_read: 0 }), catalog),
      { ok: false, reason: "no rate above the long-context threshold" });
  });

  test("a model with one threshold is not moved by other models' thresholds", () => {
    // Sonnet 4.5 (above 200K only): a 150K prompt exceeds the catalog's 128K, not its own threshold.
    close(priceGroup(group({ model: "claude-sonnet-4-5", band: contextBandOf(150_000, catalog), input: M }), catalog).usd, 3);
    close(priceGroup(group({ model: "claude-sonnet-4-5", band: contextBandOf(250_000, catalog), input: M }), catalog).usd, 6);
    // GPT-6 Sol (above 272K only): standard below, long above.
    close(priceGroup(group({ tool: "codex", model: "gpt-6-sol", band: contextBandOf(250_000, catalog), input: M }), catalog).usd, 2);
    close(priceGroup(group({ tool: "codex", model: "gpt-6-sol", band: contextBandOf(300_000, catalog), input: M }), catalog).usd, 4);
  });
});

describe("Cursor model names (#271)", () => {
  const cursor = (model, over = {}) => group({ tool: "cursor", model, ...over });
  const value = (model, over) => priceGroup(cursor(model, over))?.usd ?? null;

  test("Cursor's names map to the provider's model id, effort and thinking dropped", () => {
    assert.deepEqual(cursorModel("claude-4.6-opus-high-thinking"), { id: "claude-opus-4-6", tier: null });
    assert.deepEqual(cursorModel("claude-4.6-opus-max-thinking"), { id: "claude-opus-4-6", tier: null });
    assert.deepEqual(cursorModel("claude-4.6-sonnet-medium"), { id: "claude-sonnet-4-6", tier: null });
    assert.deepEqual(cursorModel("claude-4.5-opus-high"), { id: "claude-opus-4-5", tier: null });
    assert.deepEqual(cursorModel("claude-4.5-sonnet-thinking"), { id: "claude-sonnet-4-5", tier: null });
    assert.deepEqual(cursorModel("claude-4-sonnet-1m-thinking"), { id: "claude-sonnet-4", tier: null });
    assert.deepEqual(cursorModel("gpt-5.5-fast"), { id: "gpt-5.5", tier: "fast" });
    assert.deepEqual(cursorModel("gpt-5.4-medium-fast"), { id: "gpt-5.4", tier: "fast" });
    assert.deepEqual(cursorModel("gpt-5.1-codex-max-xhigh"), { id: "gpt-5.1-codex-max", tier: null });
    assert.deepEqual(cursorModel("gpt-5.1-codex-max"), { id: "gpt-5.1-codex-max", tier: null });
    assert.deepEqual(cursorModel("gpt-5.3-codex-high-fast"), { id: "gpt-5.3-codex", tier: "fast" });
    assert.deepEqual(cursorModel("gpt-5.4-mini-none"), { id: "gpt-5.4-mini", tier: null });
    assert.deepEqual(cursorModel("gpt-5-mini"), { id: "gpt-5-mini", tier: null });
    // Already a provider id (Cursor 3.2+ sends the model group): unchanged.
    assert.deepEqual(cursorModel("claude-opus-4-6"), { id: "claude-opus-4-6", tier: null });
  });

  test("mapped names are priced at the provider's rates", () => {
    close(value("claude-4.6-opus-high-thinking", { input: M, output: M }), 5 + 25);
    close(value("claude-4.5-sonnet-thinking", { input: M }), 3);
    // Sonnet 4 1M: Anthropic's long-context rate follows the measured prompt, not the name.
    close(value("claude-4-sonnet-1m", { input: M, band: contextBandOf(250_000) }), 6);
    close(value("claude-4-sonnet-1m", { input: M }), 3);
    close(value("gpt-5.2-high", { input: M, output: M }), 1.75 + 14);
    close(value("gpt-5.1-codex-max-medium", { input: M }), 1.25);
    close(value("gpt-5.4-mini-low", { input: M }), 0.75);
    // `-fast` is the provider's Fast (priority) tier.
    close(value("gpt-5.5-fast", { input: M, output: M }), 12.5 + 75);
    close(value("gpt-5.2-fast", { input: M }), 3.5);
    // A recorded tier wins over the name, standard included.
    close(value("gpt-5.2-fast", { service_tier: "flex", input: M }), 0.875);
    close(value("gpt-5.2-fast", { service_tier: "default", input: M }), 1.75);
  });

  test("a Fast name without a published Fast rate is unpriced, never priced as standard", () => {
    // GPT-5.2 Codex has no Fast rate in the priority file.
    assert.deepEqual(explainPrice(cursor("gpt-5.2-codex-fast", { input: M })), { ok: false, reason: "no rate for the fast tier" });
    // Nor does Anthropic for Opus 4.6 there.
    assert.equal(value("claude-4.6-opus-high-thinking-fast", { input: M }), null);
  });

  test("Cursor's own models, routers and unknown names stay unpriced", () => {
    for (const model of ["composer-2.5", "composer-2-fast", "composer-1.5", "auto", "default", "grok-4-20-thinking", "kimi-k2.5"]) {
      assert.deepEqual(explainPrice(cursor(model, { input: M })), { ok: false, reason: "provider unknown" }, model);
    }
    // Subscription-only Codex Spark: no API rate, whatever the effort.
    assert.equal(value("gpt-5.3-codex-spark-preview-high", { input: M }), null);
    // A family Cursor's naming does not cover is left as it is.
    assert.equal(value("claude-4.6-opus-ultra", { input: M }), null);
    // Claude names take -low … -max efforts (Cursor lists no -none / -minimal for them).
    assert.equal(value("claude-4.6-opus-none", { input: M }), null);
    // Names of other shapes or families stay unpriced.
    for (const model of ["gpt-4o-mini-high", "o3-medium", "gemini-3.1-pro", "gemini-3-flash"]) assert.equal(value(model, { input: M }), null, model);
    // A provider-prefixed id is looked up as it is, never rewritten (not sent by Cursor today).
    assert.equal(value("anthropic/claude-4.6-opus-high", { input: M }), null);
    // Other tools' names are never rewritten.
    assert.equal(value("claude-4.6-opus-high", { tool: "antigravity", input: M }), null);
  });
});

describe("versioned cache (admin pricing, issue #274)", () => {
  test("reuses a value until the database or the key changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-cache-"));
    const file = path.join(dir, "t.db");
    const db = new Database(file);
    try {
      db.exec("CREATE TABLE t (x INTEGER)");
      const cached = versionedCache(db);
      let runs = 0;
      const compute = (tag) => { runs++; return `${tag}:${runs}`; };
      const catalogA = {};
      const catalogB = {};
      assert.equal(cached(catalogA, () => compute("a")), "a:1");
      assert.equal(cached(catalogA, () => compute("a")), "a:1");
      assert.equal(runs, 1, "repeated reads recompute nothing");
      db.prepare("INSERT INTO t VALUES (1)").run();
      assert.equal(cached(catalogA, () => compute("a")), "a:2");
      assert.equal(runs, 2, "a write on this connection invalidates");
      assert.equal(cached(catalogB, () => compute("b")), "b:3");
      assert.equal(runs, 3, "a new catalog (a refresh) invalidates");
      // Another connection's write (the CLI, a restore) changes data_version.
      const other = new Database(file);
      other.prepare("INSERT INTO t VALUES (2)").run();
      other.close();
      assert.equal(cached(catalogB, () => compute("b")), "b:4");
      assert.equal(runs, 4, "a write from another connection invalidates");
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
