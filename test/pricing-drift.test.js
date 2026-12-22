// Pricing drift (issue #273): shared/pricing-drift.ts and scripts/pricing-drift.ts
// compare the verified rates in shared/pricing.json with LiteLLM's list.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { comparePricing, formatDriftReport, modelFamily } from "../shared/pricing-drift.ts";
import { parsePricingFile } from "../shared/pricing.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(ROOT, "scripts", "pricing-drift.ts");
const M = 1_000_000;
const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const KEYS = {
  input: "input_cost_per_token", output: "output_cost_per_token",
  cacheRead: "cache_read_input_token_cost", cacheWrite: "cache_creation_input_token_cost",
};

const pricingFile = (prices, aliases = []) =>
  parsePricingFile({ version: "2026-10-04", currency: "USD", aliases, prices });
const anthropicEntry = (over = {}) => ({
  provider: "anthropic", models: ["claude-opus-5-5"],
  standard: { rates: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 } },
  source: ANTHROPIC, ...over,
});
const openaiRates = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
const openaiEntry = (over = {}) => ({
  provider: "openai", models: ["gpt-6-sol"], longContextAbove: [272000],
  standard: { rates: openaiRates, long: [{ input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }] },
  fast: { rates: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }, long: [{ input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 }] },
  flex: { rates: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }, long: [{ input: 2, output: 7.5, cacheRead: 0.2, cacheWrite: 2.5 }] },
  source: OPENAI, ...over,
});

/** A LiteLLM entry: per-token costs (USD per million / M), with priority, flex and long-context keys. */
function lite(provider, { standard, long = [], fast, flex } = {}, extra = {}) {
  const raw = { litellm_provider: provider, mode: "chat", ...extra };
  const put = (rates, suffix) => {
    for (const [field, key] of Object.entries(KEYS)) if (rates[field] !== undefined) raw[`${key}${suffix}`] = rates[field] / M;
    if (rates.cacheWrite1h !== undefined && suffix === "") raw.cache_creation_input_token_cost_above_1hr = rates.cacheWrite1h / M;
  };
  put(standard, "");
  for (const { above, rates } of long) put(rates, `_above_${above / 1000}k_tokens`);
  for (const [tier, suffix] of [["fast", "_priority"], ["flex", "_flex"]]) {
    const t = tier === "fast" ? fast : flex;
    if (!t) continue;
    put(t.rates, suffix);
    for (const { above, rates } of t.long ?? []) put(rates, `_above_${above / 1000}k_tokens${suffix}`);
  }
  return raw;
}

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

describe("pricing drift comparison", () => {
  test("matching rates, tolerance for float noise and cent rounding, missing LiteLLM fields: no drift", () => {
    const pricing = pricingFile([
      anthropicEntry(),
      openaiEntry(),
      { provider: "openai", models: ["gpt-6-luna"], standard: { rates: { input: 0.1, output: 0.5, cacheRead: 0.125 } }, source: OPENAI },
    ]);
    const list = {
      // LiteLLM lacks cacheRead here: not a difference, only fields both sides publish are compared.
      "claude-opus-5-5": lite("anthropic", { standard: { input: 4, output: 20, cacheWrite: 5, cacheWrite1h: 8 } }),
      // A tier LiteLLM lacks (fast, flex) is not drift either.
      "gpt-6-sol": lite("openai", {
        standard: { ...openaiRates },
        long: [{ above: 272000, rates: { input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 } }],
      }),
      // 0.13 is LiteLLM's cent rounding of 0.125; 0.1 / M * M is float noise around 0.1.
      "gpt-6-luna": lite("openai", { standard: { input: 0.1, output: 0.5, cacheRead: 0.13 } }),
      "gpt-4o": lite("openai", { standard: { input: 2.5, output: 10 } }),
    };
    const drift = comparePricing(pricing, list);
    assert.equal(drift.compared, 3);
    assert.deepEqual(drift.differences, []);
    assert.deepEqual(drift.thresholdDifferences, []);
    assert.deepEqual(drift.newModels, []);
    assert.equal(drift.drift, false);
    const report = formatDriftReport(drift, pricing.version);
    assert.match(report, /3 models priced in both, 0 with rate or threshold differences, 0 new models/);
    assert.match(report, /No drift: every compared rate matches LiteLLM within \$0\.005/);
    assert.doesNotMatch(report, /### Rate differences/);
  });

  test("changed input, output, cache read/write/1h, long context, fast and flex rates are reported", () => {
    const pricing = pricingFile([anthropicEntry(), openaiEntry()]);
    const list = {
      "claude-opus-5-5": lite("anthropic", { standard: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 10 } }),
      "gpt-6-sol": lite("openai", {
        standard: { input: 3, output: 12, cacheRead: 0.3, cacheWrite: 3 },
        long: [{ above: 272000, rates: { input: 6, output: 15, cacheRead: 0.4, cacheWrite: 5 } }],
        fast: { rates: { input: 5, output: 20, cacheRead: 0.4, cacheWrite: 5 }, long: [{ above: 272000, rates: { input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 } }] },
        flex: { rates: { input: 1, output: 6, cacheRead: 0.1, cacheWrite: 1.25 }, long: [{ above: 272000, rates: { input: 2, output: 7.5, cacheRead: 0.2, cacheWrite: 3 } }] },
      }),
    };
    const drift = comparePricing(pricing, list);
    assert.equal(drift.compared, 2);
    assert.deepEqual(drift.thresholdDifferences, []);
    assert.deepEqual(drift.newModels, []);
    assert.equal(drift.drift, true);
    const find = (model, tier, field, above = null) =>
      drift.differences.find((d) => d.model === model && d.tier === tier && d.field === field && d.above === above);
    const expected = [
      ["claude-opus-5-5", "standard", "cacheWrite1h", null, 8, 10, ANTHROPIC],
      ["gpt-6-sol", "standard", "input", null, 2, 3, OPENAI],
      ["gpt-6-sol", "standard", "output", null, 10, 12, OPENAI],
      ["gpt-6-sol", "standard", "cacheRead", null, 0.2, 0.3, OPENAI],
      ["gpt-6-sol", "standard", "cacheWrite", null, 2.5, 3, OPENAI],
      ["gpt-6-sol", "standard", "input", 272000, 4, 6, OPENAI],
      ["gpt-6-sol", "fast", "input", null, 4, 5, OPENAI],
      ["gpt-6-sol", "fast", "output", 272000, 30, 40, OPENAI],
      ["gpt-6-sol", "flex", "output", null, 5, 6, OPENAI],
      ["gpt-6-sol", "flex", "cacheWrite", 272000, 2.5, 3, OPENAI],
    ];
    assert.equal(drift.differences.length, expected.length);
    for (const [model, tier, field, above, p, l, source] of expected) {
      const d = find(model, tier, field, above);
      assert.ok(d, `${model} ${tier} ${field} above ${above}`);
      close(d.priority, p);
      close(d.litellm, l);
      assert.equal(d.source, source);
      assert.equal(d.litellmKey, model);
    }
    // Sorted by provider, model, tier, above, field.
    assert.deepEqual(drift.differences[0], {
      provider: "anthropic", model: "claude-opus-5-5", tier: "standard", field: "cacheWrite1h", above: null,
      priority: 8, litellm: 10, source: ANTHROPIC, litellmKey: "claude-opus-5-5",
    });
    assert.deepEqual(
      drift.differences.slice(1).map((d) => `${d.tier}/${d.field}/${d.above === null ? "base" : d.above}`),
      ["standard/input/base", "standard/output/base", "standard/cacheRead/base", "standard/cacheWrite/base",
        "standard/input/272000", "fast/input/base", "fast/output/272000", "flex/output/base", "flex/cacheWrite/272000"],
    );
    const report = formatDriftReport(drift, pricing.version);
    assert.match(report, /### Rate differences/);
    assert.doesNotMatch(report, /### New models/);
    assert.match(report, /\| `openai\/gpt-6-sol` \| fast \| input \| — \| 4 \| 5 \| https:\/\/developers\.openai\.com\/api\/docs\/pricing \|/);
    assert.match(report, /\| `openai\/gpt-6-sol` \| flex \| cache write \| 272,000 \| 2\.5 \| 3 \|/);
    assert.match(report, /\| `anthropic\/claude-opus-5-5` \| standard \| 1-hour cache write \| — \| 8 \| 10 \|/);
    assert.equal(formatDriftReport(drift, pricing.version), report);
  });

  test("long-context thresholds and a priority long rate marked unpublished (null) are compared", () => {
    const pricing = pricingFile([
      openaiEntry(),
      {
        provider: "openai", models: ["gpt-5.5"], longContextAbove: [272000],
        standard: { rates: openaiRates, long: [null] }, source: OPENAI,
      },
    ]);
    const list = {
      "gpt-6-sol": lite("openai", {
        standard: { ...openaiRates },
        long: [
          { above: 128000, rates: { input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 } },
          { above: 272000, rates: { input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 } },
        ],
      }),
      // gpt-5.5: the priority file says no long rate is published; LiteLLM lists one.
      "gpt-5.5": lite("openai", { standard: { ...openaiRates }, long: [{ above: 272000, rates: { input: 5, output: 22.5 } }] }),
    };
    const drift = comparePricing(pricing, list);
    assert.deepEqual(drift.thresholdDifferences, [{
      provider: "openai", model: "gpt-6-sol", priority: [272000], litellm: [128000, 272000], source: OPENAI, litellmKey: "gpt-6-sol",
    }]);
    // Only the shared threshold (272000) matches; its rates are equal, so no rate rows for gpt-6-sol.
    // OpenAI's cache write falls back to input, which LiteLLM lists on the long tier too.
    assert.deepEqual(drift.differences.map((d) => [d.model, d.field, d.above, d.priority, d.litellm]).sort(), [
      ["gpt-5.5", "cacheWrite", 272000, null, 5],
      ["gpt-5.5", "input", 272000, null, 5],
      ["gpt-5.5", "output", 272000, null, 22.5],
    ]);
    assert.equal(drift.drift, true);
    const report = formatDriftReport(drift, pricing.version);
    assert.match(report, /### Long-context thresholds/);
    assert.match(report, /\| `openai\/gpt-6-sol` \| 272,000 \| 128,000, 272,000 \| https:\/\/developers\.openai\.com\/api\/docs\/pricing \|/);
    assert.match(report, /\| `openai\/gpt-5\.5` \| standard \| input \| 272,000 \| — \| 5 \|/);
  });

  test("only the rate in effect is compared: a superseded or announced one is not drift (#357)", () => {
    const at = (input, from) => ({
      provider: "openai", models: ["gpt-6-sol"], ...(from ? { from } : {}), standard: { rates: { input, output: 10 } }, source: OPENAI,
    });
    const list = { "gpt-6-sol": lite("openai", { standard: { input: 5, output: 10 } }) };
    const entries = [at(4), at(5, "2026-12-01"), at(6, "2027-03-01")];
    const inputs = (prices, day) => {
      const drift = comparePricing(pricingFile(prices), list, day);
      assert.equal(drift.compared, 1);
      return drift.differences.map((d) => d.priority);
    };
    for (const prices of [entries, [...entries].reverse()]) {
      assert.deepEqual(inputs(prices, "2026-11-30"), [4]);
      assert.deepEqual(inputs(prices, "2026-12-01"), []);
      assert.deepEqual(inputs(prices, "2027-03-01"), [6]);
      // Before every dated entry: the oldest, as usage is priced.
      assert.deepEqual(inputs(prices.filter((p) => p.from), "2026-11-30"), []);
    }
  });

  test("new models of priced providers and lines are reported; resellers, other providers and unpriced lines are not", () => {
    const pricing = pricingFile([
      anthropicEntry(),
      openaiEntry(),
    ], [
      { model: "anthropic/claude-opus-5-7", price_as: "anthropic/claude-opus-5-5", note: "covered by the alias" },
    ]);
    const list = {
      "claude-opus-5-5": lite("anthropic", { standard: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 } }),
      "gpt-6-sol": lite("openai", {
        standard: { ...openaiRates },
        long: [{ above: 272000, rates: { input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 } }],
        fast: { rates: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }, long: [{ above: 272000, rates: { input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 } }] },
        flex: { rates: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }, long: [{ above: 272000, rates: { input: 2, output: 7.5, cacheRead: 0.2, cacheWrite: 2.5 } }] },
      }),
      // New model in the priced claude-opus line: reported, with its dated snapshot merged into it.
      "claude-opus-5-6": lite("anthropic", {
        standard: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
        fast: { rates: { input: 10, output: 50 } },
      }),
      "claude-opus-5-6-2026-09-01": lite("anthropic", { standard: { input: 99, output: 99 } }),
      // Covered by the alias: not new.
      "claude-opus-5-7": lite("anthropic", { standard: { input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5, cacheWrite1h: 12 } }),
      // Another line of the same provider (claude-haiku, claude-old) the file does not price.
      "claude-haiku-5-5": lite("anthropic", { standard: { input: 0.1, output: 0.5 } }),
      "claude-old-thing": lite("anthropic", { standard: { input: 1, output: 2 } }),
      // A provider-prefixed key of the provider's own wins over the bare one.
      "anthropic/claude-opus-5-9": lite("anthropic", { standard: { input: 7, output: 35 } }),
      "claude-opus-5-9": lite("anthropic", { standard: { input: 99, output: 99 } }),
      // A new minor GPT version belongs to the priced gpt-6 line; GPT-4o/GPT-4 are older, unpriced lines.
      "gpt-6.2-sol": lite("openai", {
        standard: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        long: [{ above: 272000, rates: { input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 } }],
        flex: { rates: { input: 1.5, output: 7.5 } },
      }),
      "gpt-6.2-sol-2026-10-01": lite("openai", { standard: { input: 99, output: 99 } }),
      "gpt-4o": lite("openai", { standard: { input: 2.5, output: 10 } }),
      "gpt-4-turbo": lite("openai", { standard: { input: 10, output: 30 } }),
      // A reseller's entry (another litellm_provider): never a provider's own model.
      "claude-opus-5-8": lite("openrouter", { standard: { input: 9, output: 90 } }),
      "openrouter/claude-opus-5-8": lite("openrouter", { standard: { input: 9, output: 90 } }),
      // Non-text and unpriced entries are ignored.
      "claude-opus-image": { litellm_provider: "anthropic", mode: "image_generation", input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
    };
    const drift = comparePricing(pricing, list);
    assert.equal(drift.compared, 2);
    assert.deepEqual(drift.differences, []);
    assert.deepEqual(drift.thresholdDifferences, []);
    assert.deepEqual(drift.newModels.map((n) => `${n.provider}/${n.model}`), [
      "anthropic/claude-opus-5-6", "anthropic/claude-opus-5-9", "openai/gpt-6.2-sol",
    ]);
    const [opus56, opus59, gpt62] = drift.newModels;
    assert.equal(opus56.litellmKey, "claude-opus-5-6");
    assert.equal(opus56.providerSource, ANTHROPIC);
    close(opus56.rates.input, 5);
    close(opus56.rates.output, 25);
    close(opus56.rates.cacheRead, 0.5);
    close(opus56.rates.cacheWrite, 6.25);
    close(opus56.rates.cacheWrite1h, 10);
    assert.deepEqual(opus56.longContextAbove, []);
    assert.deepEqual(opus56.tiers, ["fast"]);
    assert.equal(opus59.litellmKey, "anthropic/claude-opus-5-9");
    close(opus59.rates.input, 7);
    close(opus59.rates.output, 35);
    assert.equal(gpt62.litellmKey, "gpt-6.2-sol");
    assert.equal(gpt62.providerSource, OPENAI);
    assert.deepEqual(gpt62.longContextAbove, [272000]);
    assert.deepEqual(gpt62.tiers, ["flex"]);
    assert.equal(drift.drift, true);

    const report = formatDriftReport(drift, pricing.version);
    assert.match(report, /3 new models in the priced lines/);
    assert.match(report, /### New models/);
    assert.match(report, /Provider pricing pages: `anthropic` https:\/\/platform\.claude\.com\/docs\/en\/about-claude\/pricing; `openai` https:\/\/developers\.openai\.com\/api\/docs\/pricing\./);
    assert.match(report, /\| anthropic \| `claude-opus-5-6` \| 5 \| 25 \| 0\.5 \| 6\.25 \| 10 \| — \| fast \|/);
    assert.match(report, /\| openai \| `gpt-6\.2-sol` \| 3 \| 15 \| 0\.3 \| 3\.75 \| — \| 272,000 \| flex \|/);
    assert.doesNotMatch(report, /claude-opus-5-7|claude-haiku-5-5|gpt-4o|claude-opus-5-8/);
  });

  test("a model under another provider is not compared and no provider page is invented", () => {
    const pricing = pricingFile([{
      provider: "anthropic", models: ["shared-model"],
      standard: { rates: { input: 1, output: 2 } }, source: ANTHROPIC,
    }]);
    const list = {
      // Same model name, but LiteLLM attributes it to another provider: not anthropic's.
      "shared-model": lite("openrouter", { standard: { input: 9, output: 9 } }),
      "shared-model-2": lite("other", { standard: { input: 9, output: 9 } }),
    };
    const drift = comparePricing(pricing, list);
    assert.equal(drift.compared, 0);
    assert.equal(drift.drift, false);
    assert.deepEqual(drift.differences, []);
    assert.deepEqual(drift.newModels, []);
  });

  test("model families group versioned, dated and variant names", () => {
    assert.equal(modelFamily("claude-opus-5-5"), "claude-opus");
    assert.equal(modelFamily("claude-opus-5-5-20260101"), "claude-opus");
    assert.equal(modelFamily("claude-3-5-sonnet-20241022"), "claude-3-5");
    assert.equal(modelFamily("claude-fable-5"), "claude-fable");
    assert.equal(modelFamily("gpt-6.1-sol"), "gpt-6.1");
    assert.equal(modelFamily("gpt-4o"), "gpt-4o");
    assert.equal(modelFamily("o4-mini"), "o4");
    assert.equal(modelFamily("codex-mini-latest"), "codex-mini");
  });
});

describe("pricing-drift CLI", () => {
  function runCli(args, env = {}) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  function withServer(handler, fn) {
    return new Promise((resolve, reject) => {
      const server = http.createServer(handler);
      server.listen(0, "127.0.0.1", async () => {
        const url = `http://127.0.0.1:${server.address().port}`;
        try {
          resolve(await fn(url));
        } catch (e) {
          reject(e);
        } finally {
          server.close();
        }
      });
    });
  }

  const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pricing-drift-"));
  const outputs = (file) => Object.fromEntries(fs.readFileSync(file, "utf8").trim().split("\n").map((l) => l.split("=")));
  const driftPricing = pricingFile([anthropicEntry()]);
  const driftList = { "claude-opus-5-5": lite("anthropic", { standard: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 9 } }) };
  const cleanList = { "claude-opus-5-5": lite("anthropic", { standard: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 } }) };

  test("writes the report file, sets the step outputs, exits 0 with or without drift", () => {
    const dir = tempDir();
    try {
      const pricingPath = path.join(dir, "pricing.json");
      const listPath = path.join(dir, "litellm.json");
      const reportPath = path.join(dir, "report.md");
      const ghOut = path.join(dir, "github-output");
      fs.writeFileSync(pricingPath, JSON.stringify(driftPricing));
      fs.writeFileSync(listPath, JSON.stringify(driftList));
      fs.writeFileSync(ghOut, "");
      const res = spawnSync(process.execPath, [SCRIPT, "--pricing", pricingPath, "--litellm", listPath, "--out", reportPath], {
        env: { ...process.env, GITHUB_OUTPUT: ghOut }, encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /1 models compared, 1 differences, 0 new models — drift found/);
      const report = fs.readFileSync(reportPath, "utf8");
      assert.match(report, /### Rate differences/);
      assert.match(report, /\| `anthropic\/claude-opus-5-5` \| standard \| 1-hour cache write \| — \| 8 \| 9 \|/);
      assert.deepEqual(outputs(ghOut), { drift: "true", differences: "1", new_models: "0", compared: "1" });

      // No drift: still exit 0, drift=false; without --out the report goes to stdout.
      fs.writeFileSync(listPath, JSON.stringify(cleanList));
      fs.writeFileSync(ghOut, "");
      const clean = spawnSync(process.execPath, [SCRIPT, "--pricing", pricingPath, "--litellm", listPath], {
        env: { ...process.env, GITHUB_OUTPUT: ghOut }, encoding: "utf8",
      });
      assert.equal(clean.status, 0, clean.stderr);
      assert.match(clean.stdout, /No drift: every compared rate matches LiteLLM/);
      assert.deepEqual(outputs(ghOut), { drift: "false", differences: "0", new_models: "0", compared: "1" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("downloads from a URL (--litellm or LITELLM_PRICES_URL)", async () => {
    const dir = tempDir();
    try {
      const pricingPath = path.join(dir, "pricing.json");
      const ghOut = path.join(dir, "github-output");
      const reportPath = path.join(dir, "report.md");
      fs.writeFileSync(pricingPath, JSON.stringify(driftPricing));
      fs.writeFileSync(ghOut, "");
      let hits = 0;
      let body = JSON.stringify(driftList);
      await withServer((req, res) => {
        hits++;
        if (req.url === "/missing") {
          res.writeHead(404);
          res.end("nope");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
      }, async (url) => {
        const viaArg = await runCli(["--pricing", pricingPath, "--litellm", `${url}/list`, "--out", reportPath],
          { GITHUB_OUTPUT: ghOut, LITELLM_PRICES_URL: "" });
        assert.equal(viaArg.code, 0, viaArg.stderr);
        assert.equal(hits, 1);
        assert.deepEqual(outputs(ghOut), { drift: "true", differences: "1", new_models: "0", compared: "1" });
        assert.match(fs.readFileSync(reportPath, "utf8"), /### Rate differences/);

        const viaEnv = await runCli(["--pricing", pricingPath], { GITHUB_OUTPUT: ghOut, LITELLM_PRICES_URL: `${url}/list` });
        assert.equal(viaEnv.code, 0, viaEnv.stderr);
        assert.equal(hits, 2);
        assert.match(viaEnv.stdout, /### Rate differences/);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("network, HTTP and parse failures exit non-zero and write no report or outputs", async () => {
    const dir = tempDir();
    try {
      const pricingPath = path.join(dir, "pricing.json");
      const reportPath = path.join(dir, "report.md");
      const ghOut = path.join(dir, "github-output");
      fs.writeFileSync(pricingPath, JSON.stringify(driftPricing));
      fs.writeFileSync(ghOut, "");
      await withServer((req, res) => {
        if (req.url === "/error") {
          res.writeHead(500);
          res.end("boom");
        } else if (req.url === "/bad-json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{not json");
        } else if (req.url === "/not-list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ sample_spec: { litellm_provider: "one of https://docs.litellm.ai/docs/providers" } }));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("[]");
        }
      }, async (url) => {
        const error = await runCli(["--pricing", pricingPath, "--litellm", `${url}/error`, "--out", reportPath], { GITHUB_OUTPUT: ghOut });
        assert.notEqual(error.code, 0);
        assert.match(error.stderr, /HTTP 500/);
        assert.equal(fs.existsSync(reportPath), false);
        assert.equal(fs.readFileSync(ghOut, "utf8"), "");

        const badJson = await runCli(["--pricing", pricingPath, "--litellm", `${url}/bad-json`, "--out", reportPath], { GITHUB_OUTPUT: ghOut });
        assert.notEqual(badJson.code, 0);
        assert.match(badJson.stderr, /not valid JSON/);
        assert.equal(fs.existsSync(reportPath), false);

        const notList = await runCli(["--pricing", pricingPath, "--litellm", `${url}/not-list`, "--out", reportPath], { GITHUB_OUTPUT: ghOut });
        assert.notEqual(notList.code, 0);
        assert.match(notList.stderr, /no priced text model/);
        assert.equal(fs.existsSync(reportPath), false);
      });
      // A refused connection fails loudly too.
      const refused = await runCli(["--pricing", pricingPath, "--litellm", "http://127.0.0.1:1/list", "--out", reportPath], { GITHUB_OUTPUT: ghOut });
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /could not|fetch failed|ECONNREFUSED/i);
      assert.equal(fs.existsSync(reportPath), false);
      assert.equal(fs.readFileSync(ghOut, "utf8"), "");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a malformed priority file or an empty LITELLM_PRICES_URL fails before any report", () => {
    const dir = tempDir();
    try {
      const pricingPath = path.join(dir, "pricing.json");
      const badPricing = path.join(dir, "bad-pricing.json");
      const listPath = path.join(dir, "litellm.json");
      const reportPath = path.join(dir, "report.md");
      fs.writeFileSync(pricingPath, JSON.stringify(driftPricing));
      fs.writeFileSync(badPricing, JSON.stringify({ ...driftPricing, prices: [{ ...driftPricing.prices[0], source: "http://example.com/prices" }] }));
      fs.writeFileSync(listPath, JSON.stringify(cleanList));
      const bad = spawnSync(process.execPath, [SCRIPT, "--pricing", badPricing, "--litellm", listPath, "--out", reportPath], { encoding: "utf8" });
      assert.notEqual(bad.status, 0);
      assert.match(bad.stderr, /source must be an official https pricing page/);
      assert.equal(fs.existsSync(reportPath), false);

      const empty = spawnSync(process.execPath, [SCRIPT, "--pricing", pricingPath], {
        env: { ...process.env, LITELLM_PRICES_URL: "  " }, encoding: "utf8",
      });
      assert.notEqual(empty.status, 0);
      assert.match(empty.stderr, /LITELLM_PRICES_URL is empty/);

      const missing = spawnSync(process.execPath, [SCRIPT, "--pricing", path.join(dir, "missing.json"), "--litellm", listPath], { encoding: "utf8" });
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr, /could not read/);

      const help = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" });
      assert.equal(help.status, 0);
      assert.match(help.stdout, /Usage: node scripts\/pricing-drift\.ts/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
