import { Hono } from "hono";
import type { IngestBatchResult, IngestResult, Tool } from "../../shared/types.ts";
import {
  activityClearedAt, deletedEventCheck, dropSnapshotRows, findDeviceByKey, insertQuotaSnapshot, recordCollectorVersion,
  setSessionContext, upsertUsageEvent, type UpsertResult,
} from "../db/queries.ts";
import { nowSec, type DB } from "../db/schema.ts";
import { readJson } from "../lib/http.ts";
import { checkCollector, collectorVersion, hasConsumption, normalizerFor } from "../lib/ingest.ts";
import { LIMITS, tokenBuckets, tooManyRequests } from "../lib/rate-limit.ts";
import { bearerKey } from "../lib/viewer-auth.ts";

/**
 * Device ingestion: POST /api/ingest/<tool slug>, authenticated by device
 * key, NOT by viewer session. The slug picks the payload normalizer; there
 * is no default tool, so a bare /api/ingest is a 404.
 */
export function ingestRoutes(db: DB) {
  // Per device key and tool: a leaked key can only add rows this fast
  // (revoke it). See LIMITS for why replays have their own budget.
  const requests = tokenBuckets(LIMITS.ingestRequests);
  const replays = tokenBuckets(LIMITS.ingestReplays);
  const writes = tokenBuckets(LIMITS.ingestWrites);
  return new Hono().post("/:tool", async (c) => {
    const tool = c.req.param("tool");
    const normalize = normalizerFor(tool);
    if (!normalize) return c.json({ error: `unknown tool "${tool}"` }, 404);

    const key = bearerKey(c);
    if (!key) {
      return c.json({ error: "missing Authorization: Bearer <device key> header" }, 401);
    }
    const device = findDeviceByKey(db, key);
    if (!device) return c.json({ error: "unknown or revoked device key" }, 401);
    // Taken before reading the body, so a burst of parallel requests
    // cannot all pass the check; given back below if it was only a replay.
    const bucket = `${device.id}:${tool}`;
    const wait = Math.max(requests.wait(bucket), replays.wait(bucket));
    if (wait) return tooManyRequests(c, wait);
    requests.take(bucket);

    const body = await readJson(c);
    // The URL says which tool this is; a payload claiming another one is a
    // misconfigured collector, not something to guess about.
    if (body.tool !== undefined && body.tool !== tool) {
      return c.json({ error: `payload tool "${String(body.tool)}" does not match /api/ingest/${tool}` }, 400);
    }

    const batch = normalize(body);
    // Every post says which collector version sent it (0: from before
    // versions), recorded per device and tool for Settings → Devices. An
    // empty body is the installer's key check, not a collector.
    const keyCheck = Object.keys(body).length === 0;
    const version = collectorVersion(body, tool);
    const check = checkCollector(tool as Tool, version);
    if (!keyCheck) recordCollectorVersion(db, device.id, tool, version, nowSec());
    const update = check.outdated && !keyCheck ? { update: { latest: check.latest, minimum: check.minimum } } : {};
    if (check.refused && !keyCheck) {
      return c.json({
        error: `${tool} collector v${version} is no longer accepted (minimum v${check.minimum}): update it`,
        ...update,
      }, 426);
    }
    const received = nowSec();
    const counts = { stored: 0, updated: 0, deduped: 0 };
    // Activity the user deleted stays deleted: messages they deleted (by id,
    // whatever time a skewed clock gives them) and anything dated up to the
    // deletion are dropped, answered as replays so collectors move on.
    // Read outside the write transaction below: safe only because nothing
    // awaits in between (better-sqlite3 is synchronous).
    const clearedAt = activityClearedAt(db, device.user_id);
    const deleted = (at: number) => clearedAt !== null && at <= clearedAt;
    const deletedId = clearedAt === null ? () => false : deletedEventCheck(db, device.user_id);
    let single: UpsertResult | null = null;

    const overBudget = new Error("over the row budget");
    let rowWait = 0;
    try {
      db.transaction(() => {
        const sessions = new Map<string, number>(); // session → oldest message time
        for (const m of batch.messages) {
          if (deleted(m.occurred_at) || deletedId(m.event_id)) {
            counts.deduped += 1;
            single = "deduped";
            continue;
          }
          if (m.session_id) sessions.set(m.session_id, Math.min(sessions.get(m.session_id) ?? m.occurred_at, m.occurred_at));
          // Empty messages skip the usage row so event counts stay honest.
          if (!hasConsumption(m)) continue;
          single = upsertUsageEvent(db, {
            ...m, device_id: device.id, user_id: device.user_id, tool: batch.tool, received_at: received,
          });
          counts[single] += 1;
        }
        // Out of rows: undo this batch's rows (a replay wrote none and passes).
        rowWait = counts.stored + counts.updated ? writes.wait(bucket) : 0;
        if (rowWait) throw overBudget;
        for (const [s, since] of sessions) dropSnapshotRows(db, device.user_id, s, since);
      })();
    } catch (err) {
      if (err !== overBudget) throw err;
    }
    if (rowWait) {
      single = null;
    } else if (batch.messages.length && counts.stored + counts.updated === 0) {
      // Only a replay: charged to the replay budget instead.
      requests.take(bucket, -1);
      replays.take(bucket);
    } else {
      writes.take(bucket, counts.stored + counts.updated);
    }

    // Quotas and the context gauge are kept even when the rows were refused:
    // they are what the dashboard shows right now.
    db.transaction(() => {
      // A Codex batch can hold several rollouts: the last one's are the batch's own, applied last.
      for (const { context, quotas, measured_at } of [...(batch.snapshots ?? []), batch]) {
        if (deleted(measured_at)) continue;
        if (context) setSessionContext(db, device.user_id, context.session_id, context.used_pct, context.window_size);
        // Quotas are snapshots: latest value wins, never summed. They are dated
        // by the observation time (already capped at now), so a replayed
        // payload cannot overwrite a newer snapshot with stale rate_limits.
        for (const q of quotas) {
          insertQuotaSnapshot(db, {
            device_id: device.id,
            user_id: device.user_id,
            account_ref: batch.account_ref,
            tool: batch.tool,
            limit_type: q.limit_type,
            used_pct: q.used_pct,
            resets_at: q.resets_at,
            measured_at,
          });
        }
      }
    })();
    if (rowWait) return tooManyRequests(c, rowWait);

    if (!batch.single) {
      const snapshots = batch.snapshots?.length ? { snapshots: batch.snapshots.length } : {};
      return c.json<IngestBatchResult>({ ok: true, messages: batch.messages.length, ...counts, ...snapshots, ...update });
    }
    const result = single as UpsertResult | null;
    return c.json<IngestResult>({
      ok: true,
      stored: result === "stored",
      updated: result === "updated",
      deduped: result === "deduped",
      event_id: batch.messages[0]?.event_id ?? null,
      ...update,
    });
  })
    // Collectors have no viewer session: without this, a bare /api/ingest
    // would fall through to the session gate and look like a 401.
    .all("*", (c) => c.json({ error: "use POST /api/ingest/<tool>, e.g. /api/ingest/claude-code" }, 404));
}
