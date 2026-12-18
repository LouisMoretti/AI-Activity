// LiteLLM's community model price list as the fallback pricing catalog
// (shared/pricing.ts, issue #268). The mapping itself lives in
// shared/litellm.ts, shared with the pricing drift check (issue #273).
// Downloaded at most once a day and kept next to the database, so a restart
// or GitHub being down changes nothing; a download that fails or does not
// look like the price list keeps the copy already there. Usage priced from
// it is flagged unverified: nobody checked these rates against the provider.
import fs from "node:fs";
import path from "node:path";
import { catalogOf, DEFAULT_LITELLM_URL, toEntry } from "../../shared/litellm.ts";
import type { Catalog } from "../../shared/pricing.ts";

export { catalogOf, DEFAULT_LITELLM_URL, toEntry };

const REFRESH_SEC = 86400;
const MAX_BYTES = 50 * 1024 * 1024;

export interface LiteLLMStatus {
  /** Where the list is downloaded from; null: the fallback catalog is off. */
  url: string | null;
  /** When the copy in use was downloaded; null: none yet. */
  fetched_at: number | null;
  /** Priced text models in it. */
  models: number;
  /** Why the last download failed (the copy in use stays), or null. */
  error: string | null;
}

/** The fallback catalog of this server, refreshed in the background. */
export interface LiteLLM {
  catalog(): Catalog | null;
  status(): LiteLLMStatus;
  /** Downloads the list now (also on its own once a day). */
  refresh(): Promise<void>;
  stop(): void;
}

/**
 * Starts the fallback catalog: loads the copy kept at `cacheFile`, then
 * downloads a new one if it is missing or more than a day old, and checks
 * again every hour. `url` null: off.
 */
export function startLiteLLM(url: string | null, cacheFile: string, now = () => Math.floor(Date.now() / 1000)): LiteLLM {
  let current: (Catalog & { size: number }) | null = null;
  let fetchedAt: number | null = null;
  let error: string | null = null;
  let running: Promise<void> | null = null;

  try {
    const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as { fetched_at?: unknown; list?: unknown };
    if (url && typeof saved.fetched_at === "number" && saved.list && typeof saved.list === "object") {
      const c = catalogOf(saved.list as Record<string, unknown>);
      if (c.size) [current, fetchedAt] = [c, saved.fetched_at];
    }
  } catch {
    // No copy yet (or an unreadable one): the first download makes it.
  }

  async function download(): Promise<void> {
    if (!url) return;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const length = Number(res.headers.get("content-length") ?? 0);
      if (length > MAX_BYTES) throw new Error("too large");
      const text = await res.text();
      if (text.length > MAX_BYTES) throw new Error("too large");
      const list = JSON.parse(text) as unknown;
      if (!list || typeof list !== "object" || Array.isArray(list)) throw new Error("not a price list");
      const c = catalogOf(list as Record<string, unknown>);
      if (!c.size) throw new Error("no priced text model in it");
      // Kept trimmed to what is priced, written whole before it replaces the copy.
      const kept = Object.fromEntries(Object.entries(list).filter(([k, v]) => toEntry(k, v)));
      const at = now();
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(`${cacheFile}.tmp`, JSON.stringify({ url, fetched_at: at, list: kept }), { mode: 0o600 });
      fs.renameSync(`${cacheFile}.tmp`, cacheFile);
      [current, fetchedAt, error] = [c, at, null];
    } catch (e) {
      error = (e as Error).message || String(e);
      console.error(`LiteLLM price list not updated (${url}): ${error}`);
    }
  }

  const refresh = () => (running ??= download().finally(() => { running = null; }));
  const due = () => url !== null && (fetchedAt === null || now() - fetchedAt >= REFRESH_SEC);
  if (due()) void refresh();
  const timer = setInterval(() => { if (due()) void refresh(); }, 3600_000);
  timer.unref();

  return {
    catalog: () => current,
    status: () => ({ url, fetched_at: fetchedAt, models: current?.size ?? 0, error }),
    refresh,
    stop: () => clearInterval(timer),
  };
}
