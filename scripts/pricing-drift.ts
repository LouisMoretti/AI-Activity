// Pricing drift check (issue #273): downloads LiteLLM's price list and
// compares it with shared/pricing.json through shared/pricing-drift.ts.
// Prints a Markdown report (or writes it with --out) and, under GitHub
// Actions, sets the step outputs drift, differences, new_models and compared.
// Exit code 0 whether or not drift was found; any download, parse or
// validation failure exits 1 (so the workflow never opens a bogus issue).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePricingFile } from "../shared/pricing.ts";
import { comparePricing, formatDriftReport } from "../shared/pricing-drift.ts";
import { catalogOf, DEFAULT_LITELLM_URL } from "../shared/litellm.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PRICING = path.join(ROOT, "shared", "pricing.json");
const MAX_BYTES = 50 * 1024 * 1024;

interface Args {
  help: boolean;
  pricing: string;
  litellm: string | null;
  out: string | null;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { help: false, pricing: DEFAULT_PRICING, litellm: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      args.help = true;
      continue;
    }
    if (!["--pricing", "--litellm", "--out"].includes(flag)) throw new Error(`unknown argument ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--pricing") args.pricing = value;
    else if (flag === "--litellm") args.litellm = value;
    else args.out = value;
  }
  return args;
}

const USAGE = "Usage: node scripts/pricing-drift.ts [--pricing FILE] [--litellm URL|FILE] [--out REPORT.md]\n" +
  "  --pricing  priority file (default: shared/pricing.json)\n" +
  "  --litellm  LiteLLM price list URL or local file (default: $LITELLM_PRICES_URL, else LiteLLM's GitHub file)\n" +
  "  --out      write the Markdown report there instead of stdout\n";

function parseList(text: string): Record<string, unknown> {
  if (text.length > MAX_BYTES) throw new Error("the price list is too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`the price list is not valid JSON: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a price list (a JSON object is required)");
  const list = parsed as Record<string, unknown>;
  if (catalogOf(list).size === 0) throw new Error("no priced text model in the price list");
  return list;
}

async function loadList(source: string): Promise<Record<string, unknown>> {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source, { signal: AbortSignal.timeout(30_000), redirect: "follow" });
    if (!res.ok) throw new Error(`could not download ${source}: HTTP ${res.status}`);
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error(`${source}: too large`);
    return parseList(await res.text());
  }
  return parseList(fs.readFileSync(path.resolve(source), "utf8"));
}

function setOutputs(values: Record<string, string | number | boolean>): void {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  fs.appendFileSync(file, Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  let source = args.litellm;
  if (source === null) {
    const env = process.env.LITELLM_PRICES_URL;
    if (env !== undefined && env.trim() === "") throw new Error("LITELLM_PRICES_URL is empty: give --litellm <url|path>");
    source = env ?? DEFAULT_LITELLM_URL;
  }
  let rawPricing: unknown;
  try {
    rawPricing = JSON.parse(fs.readFileSync(args.pricing, "utf8"));
  } catch (e) {
    throw new Error(`could not read ${args.pricing}: ${(e as Error).message}`);
  }
  const pricing = parsePricingFile(rawPricing);
  const list = await loadList(source);
  const drift = comparePricing(pricing, list);
  const report = formatDriftReport(drift, pricing.version);
  if (args.out) fs.writeFileSync(args.out, report);
  else process.stdout.write(report);
  const differences = drift.differences.length + drift.thresholdDifferences.length;
  setOutputs({
    drift: drift.drift,
    differences,
    new_models: drift.newModels.length,
    compared: drift.compared,
  });
  console.error(`pricing drift: ${drift.compared} models compared, ${differences} differences, ` +
    `${drift.newModels.length} new models — ${drift.drift ? "drift found" : "no drift"}`);
}

main().catch((e: unknown) => {
  console.error(`pricing-drift: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
