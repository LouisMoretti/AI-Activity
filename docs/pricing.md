# API-equivalent value

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

### API-equivalent value (`shared/pricing.ts`, issues #113, #268)

- Rates are data, logic is code. `shared/pricing.json` is the priority
  file: `prices` are published retail API rates (USD per million tokens),
  one entry per provider and model set with its official `source` and
  `from` (the UTC day it took effect; absent: since release); `aliases`
  price a stored model as another (`price_as`, with a `note`). `version`
  changes with every edit and is returned with the values
  (`PRICING_VERSION`). `parsePricingFile` validates it at import (the
  server does not start on a bad edit). Never add a rate without an
  official source, and never price a model "like" a similar one: alias
  only to the same model sold elsewhere.
- When a published rate changes, add an entry with its `from` day and keep
  the old one, so earlier usage keeps its rate (Sonnet 5.5 cache reads from
  2026-10-07, GPT-5.6 Sol after its promotion from 2026-12-01). An announced
  change is entered ahead (GPT-6.2 Ultrafast from 2027-03-01); editing such a
  model means editing both entries. The weekly drift check compares only the
  entry in effect that day.
- Lookup (`explainPrice`): a stored model resolves to provider and id
  (aliases first; `provider/model` as stored, else the tool's: Claude Code
  → anthropic, Codex → openai, Cursor and Antigravity by the id's prefix),
  then the priority file, then the fallback catalog (also when the
  priority entry lacks the group's tier, region, long-context or cache
  rate: a partial verified entry never hides a complete community one)
  (`server/lib/litellm.ts`: LiteLLM's list, provider-own entries only,
  usage flagged `unverified`), else unpriced with a reason. Every tool is
  priced this way; stored counts must stay disjoint (input without cache,
  output with reasoning).
- Cursor's own model names (`cursorModel`, issue #271) are undone before
  the lookup, only where the name certainly is the provider's model:
  `claude-<version>-<opus|sonnet|haiku>` → `claude-<family>-<version>`,
  and the reasoning effort (GPT's `-none` … `-xhigh`, Claude's `-low` …
  `-max`),
  `-thinking` and `-1m` dropped (none changes the per-token rate;
  long-context rates follow the measured prompt); `-fast` prices the
  provider's Fast tier when no tier was recorded (unpriced where none is
  published). Cursor's own models (`composer-…`), `auto`, `default` and
  any other name are not rewritten (unpriced unless already a provider's
  id); a GPT name without a published rate (Codex Spark) loses its effort
  and stays unpriced. Sources: https://cursor.com/docs/models and Cursor's
  `agent --list-models`.
- Long context: `longContextAbove` is a list of thresholds, ascending, and
  each tier's `long` one rate (or null: none published, unpriced) per
  threshold. A request is priced at the highest threshold its prompt
  exceeds, for the whole request.
- LiteLLM (`LITELLM_PRICES_URL`, default its GitHub raw file; empty: off;
  tests set it empty): downloaded in the background at start when the
  copy is missing or a day old, rechecked hourly, kept trimmed in
  `litellm-prices.json` next to the database (atomic write); a failed or
  malformed download keeps the copy in use and shows the error in the
  admin panel, whose "Refresh now" (`POST /api/admin/pricing/refresh`,
  admin only) downloads at once, one download at a time. Text models with input and output rates only, per-token
  costs above $1,000 per million dropped; its `_priority` / `_flex` /
  `_above_<N>k_tokens` / `_above_1hr` fields map to Fast, Flex, long
  context (every `<N>` of a model, e.g. Gemini's 128K and 200K) and 1-hour
  cache writes. No effective dates: current rates.
- Reads group usage by tool, model, tier, region, context band (how many
  `longContextThresholds(catalog)` a message's prompt `input + cache read + cache
  write` exceeds: long-context rates apply to the whole request) and
  pricing period (between `PRICE_BOUNDARIES`), from the covering index,
  then price each group in JS (`priceGroup`). The dashboard (`summary`)
  and the leaderboard share it, so their values agree.
- `ApiValue`: `usd` (null when nothing is priced, never 0),
  `priced_tokens`, `unpriced_tokens`, `lower_bound` (cache writes without
  their 5-minute / 1-hour split, priced at the 5-minute rate),
  `current_rate_fallback` (usage before its model's oldest published rate,
  priced at that rate), `unverified` (some usage priced from LiteLLM).
  A category with tokens but no rate (e.g. cache reads) leaves the group
  unpriced. The UI shows "≈", "≥" for a lower bound, and the share of
  tokens priced (`fmtPriced`, rounded down) when some were left out.
- Rules worth knowing: OpenAI cache writes are billed as input on models
  without a cache-write rate; Codex Fast mode (`priority`/`fast`) uses the
  published Fast rates (as requested: a Fast request OpenAI downgraded to
  Standard under load is billed Standard, but the rollout keeps the
  requested tier, so it is valued slightly too high); Anthropic `speed: "fast"` only where a fast rate
  is published; `inference_geo: "us"` 1.1× on Claude 4.6 and later;
  Sonnet 4 / 4.5 above 200K prompt tokens 2× input and cache, 1.5× output.
  Not measured, so not included: batch discounts, server tool fees,
  OpenAI data residency, negotiated discounts.
