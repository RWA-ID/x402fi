import { desc, eq, inArray, sql } from "drizzle-orm";
import { listings, payments, reviews, services } from "@/db/schema";
import { reviewTarget } from "@/lib/reviews";
import { db, envAsync } from "@/lib/server/env";
import { currentSeller } from "@/lib/server/session";
import { reachSince } from "@/lib/server/stats";
import { EMPTY_REACH, statDay } from "@/lib/stats";

export async function GET() {
  const seller = await currentSeller();
  if (!seller) return Response.json({ error: "Sign in first." }, { status: 401 });
  const d = db(await envAsync());
  const mine = await d.select().from(listings).where(eq(listings.seller, seller)).orderBy(desc(listings.createdAt));
  const ids = mine.map((l) => l.id);
  if (!ids.length) return Response.json({ endpoints: [], listings: [], payments: [], daily: [], serviceNames: {}, totals: { revenueAtomic: "0", calls: 0, failed: 0 } });

  const since = Math.floor(Date.now() / 1000) - 30 * 86400;
  const [recent, daily, totals, perListing] = await Promise.all([
    d.select().from(payments).where(inArray(payments.listingId, ids)).orderBy(desc(payments.createdAt)).limit(100),
    d
      .select({
        day: sql<string>`strftime('%Y-%m-%d', ${payments.createdAt}, 'unixepoch')`,
        revenue: sql<number>`sum(case when ${payments.status} = 'settled' then cast(${payments.amountAtomic} as integer) else 0 end)`,
        calls: sql<number>`sum(case when ${payments.status} = 'settled' then 1 else 0 end)`,
      })
      .from(payments)
      .where(sql`${inArray(payments.listingId, ids)} and ${payments.createdAt} >= ${since}`)
      .groupBy(sql`1`)
      .orderBy(sql`1`),
    d
      .select({
        revenue: sql<number>`coalesce(sum(case when ${payments.status} = 'settled' then cast(${payments.amountAtomic} as integer) else 0 end), 0)`,
        calls: sql<number>`coalesce(sum(case when ${payments.status} = 'settled' then 1 else 0 end), 0)`,
        failed: sql<number>`coalesce(sum(case when ${payments.status} in ('settle_failed','upstream_failed') then 1 else 0 end), 0)`,
      })
      .from(payments)
      .where(inArray(payments.listingId, ids)),
    d
      .select({ id: payments.listingId, revenue: sql<number>`coalesce(sum(cast(${payments.amountAtomic} as integer)), 0)`, calls: sql<number>`count(*)` })
      .from(payments)
      .where(sql`${inArray(payments.listingId, ids)} and ${payments.status} = 'settled'`)
      .groupBy(payments.listingId),
  ]);
  const per = new Map(perListing.map((p) => [p.id, p]));
  // Reach over the same 30 days: views, unique visitors, Try it presses, agent lookups (lib/stats).
  const e = await envAsync();
  const reach = await reachSince(e, ids, statDay(Date.now() - 29 * 86_400_000)).catch(() => new Map());
  const svc = await d
    .select({ id: services.id, name: services.name, listingId: services.listingId, pricing: services.pricing, status: services.status, exampleResponse: services.exampleResponse, method: services.method, path: services.path })
    .from(services)
    .where(inArray(services.listingId, ids));
  // Live paid endpoints with no example response: agents (feed, MCP) cannot see what they would buy.
  const missing = new Map<string, string[]>();
  for (const s of svc) {
    if (s.status !== "live" || s.pricing === "free" || s.pricing === "native" || s.exampleResponse) continue;
    missing.set(s.listingId, [...(missing.get(s.listingId) ?? []), s.name]);
  }
  // Every live endpoint is the seller's own x402 URL: a payee name must list that origin, not x402Fi's.
  const native = (id: string) => {
    const live = svc.filter((s) => s.listingId === id && s.status === "live");
    return live.length > 0 && live.every((s) => s.pricing === "native");
  };
  // Security reviews, with the private states the lister needs (findings sent, fixes submitted).
  const rv = await d.select().from(reviews).where(inArray(reviews.listingId, ids));
  const R = new Map(rv.map((r) => [r.serviceId, r]));
  const up = new Map(mine.map((l) => [l.id, l.upstreamUrl]));
  const endpoints = svc.map((s) => {
    const r = R.get(s.id);
    return {
      id: s.id, listingId: s.listingId, name: s.name, method: s.method, path: s.path, status: s.status,
      review: r ? {
        state: r.state, repoUrl: r.repoUrl, commit: r.commit, contact: r.contact,
        reviewedCommit: r.reviewedCommit, reportUrl: r.reportUrl, reviewedAt: r.reviewedAt,
        outOfDate: r.state === "reviewed" && r.reviewedTarget !== reviewTarget(s.method, s.path, up.get(s.listingId) ?? ""),
      } : null,
    };
  });
  return Response.json({
    endpoints,
    serviceNames: Object.fromEntries(svc.map((s) => [s.id, s.name])),
    listings: mine.map(({ upstreamSecret: _s, textScan: _t, ...l }) => ({ ...l, native: native(l.id), revenueAtomic: String(per.get(l.id)?.revenue ?? 0), calls: per.get(l.id)?.calls ?? 0, missingExamples: missing.get(l.id) ?? [], reach30: reach.get(l.id) ?? EMPTY_REACH })),
    payments: recent.map(({ deliveryScan: _d, ...p }) => p),
    daily: daily.map((r) => ({ day: r.day, revenueAtomic: String(r.revenue ?? 0), calls: r.calls ?? 0 })),
    totals: { revenueAtomic: String(totals[0]?.revenue ?? 0), calls: totals[0]?.calls ?? 0, failed: totals[0]?.failed ?? 0 },
  });
}
