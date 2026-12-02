import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { AppEnv } from "./env";
import { BUMP_SQL, PRUNE_VISITORS_SQL, VISIT_SQL, foldTotals, statDay, totalsSql, visitorKey, type ListingReach, type StatEvent } from "@/lib/stats";

/** The salt for one UTC day: random, kept in KV for two days, then gone. */
async function daySalt(e: AppEnv, day: number): Promise<string> {
  const key = `stats-salt:${day}`;
  const have = await e.KV.get(key);
  if (have) return have;
  const fresh = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  // Two concurrent first visits may each write a salt; the loser's visitor counts once more. Harmless.
  await e.KV.put(key, fresh, { expirationTtl: 2 * 86_400 });
  return fresh;
}

/** Adds one to a listing's count for today. Never throws: stats must not break a page or a tool. */
export async function bump(e: AppEnv, listingId: string, event: StatEvent): Promise<void> {
  await e.DB.prepare(BUMP_SQL).bind(listingId, statDay(), event).run().catch(() => {});
}

/** A page view: counts the view, and the visitor the first time they are seen today. */
export async function recordView(e: AppEnv, listingId: string, ip: string, ua: string): Promise<void> {
  try {
    const day = statDay();
    const visitor = await visitorKey(await daySalt(e, day), ip, ua, listingId);
    const [, seen] = await e.DB.batch([
      e.DB.prepare(BUMP_SQL).bind(listingId, day, "view"),
      e.DB.prepare(VISIT_SQL).bind(listingId, day, visitor),
    ]);
    if ((seen.meta?.changes ?? 0) > 0) {
      await e.DB.prepare(BUMP_SQL).bind(listingId, day, "visitor").run();
      // About one new visitor in fifty clears keys older than yesterday.
      if (Math.random() < 0.02) await e.DB.prepare(PRUNE_VISITORS_SQL).bind(day).run();
    }
  } catch {
    // Stats are best effort.
  }
}

/** Runs a stats write after the response is sent when the platform allows it. */
export function later(work: Promise<void>): void {
  try {
    getCloudflareContext().ctx.waitUntil(work);
  } catch {
    void work;
  }
}

/** Views, visitors, Try it presses and agent lookups per listing since `sinceDay` (UTC day start). */
export async function reachSince(e: AppEnv, listingIds: string[], sinceDay: number): Promise<Map<string, ListingReach>> {
  if (!listingIds.length) return new Map();
  const res = await e.DB.prepare(totalsSql(listingIds.length)).bind(sinceDay, ...listingIds).all<{ listing_id: string; event: string; n: number }>();
  return foldTotals(res.results ?? []);
}
