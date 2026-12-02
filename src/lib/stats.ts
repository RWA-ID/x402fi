/**
 * Listing stats: daily counts per listing, so sellers (and later featured slots) can see reach.
 *
 *   view     a listing page was opened in a browser (counted by a beacon after the page runs,
 *            so crawlers that do not run scripts are not counted)
 *   visitor  the first view of a listing by one visitor in one UTC day
 *   try      a Try it button was pressed (before any signing; paid calls are in `payments`)
 *   agent    an agent asked for the listing over MCP (get_listing)
 *
 * Privacy: counts only. A visitor key is sha256(daily salt, IP, user agent, listing), the salt
 * is random per UTC day and kept two days, and keys older than yesterday are deleted. No
 * cookies, no IP stored, no way to link a visitor across days.
 */
export const STAT_EVENTS = ["view", "visitor", "try", "agent"] as const;
export type StatEvent = (typeof STAT_EVENTS)[number];
/** Events a browser may report through /api/track. `visitor` is derived; `agent` is server-side. */
export const BEACON_EVENTS = ["view", "try"] as const;
export type BeaconEvent = (typeof BEACON_EVENTS)[number];

export const isBeaconEvent = (v: unknown): v is BeaconEvent => typeof v === "string" && (BEACON_EVENTS as readonly string[]).includes(v);

/** Adds one to a count. Bind: listingId, day, event. */
export const BUMP_SQL = `INSERT INTO listing_stats (listing_id, day, event, count) VALUES (?, ?, ?, 1)
ON CONFLICT (listing_id, day, event) DO UPDATE SET count = count + 1`;

/** Records a visitor key; changes = 1 only the first time that visitor is seen today. Bind: listingId, day, visitor. */
export const VISIT_SQL = `INSERT OR IGNORE INTO listing_visitors (listing_id, day, visitor) VALUES (?, ?, ?)`;

/** Deletes visitor keys older than yesterday. Bind: today. */
export const PRUNE_VISITORS_SQL = `DELETE FROM listing_visitors WHERE day < ? - 86400`;

/** Totals per listing and event since a day. Bind: since; listing ids are appended as placeholders. */
export const totalsSql = (n: number) =>
  `SELECT listing_id, event, SUM(count) AS n FROM listing_stats WHERE day >= ? AND listing_id IN (${Array(n).fill("?").join(",")}) GROUP BY listing_id, event`;

/** Start of the UTC day, unix seconds. */
export function statDay(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 86_400_000) * 86_400;
}

/** Crawlers, link previews, uptime checks and scripted clients: not counted. */
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|quora|pinterest|vkshare|whatsapp|telegram|discord|skype|slack|headless|lighthouse|pagespeed|gtmetrix|uptime|monitor|curl|wget|python|node-fetch|axios|go-http|java\/|okhttp|httpclient|postman|insomnia/i;

/** True when a request should count as a person: a browser user agent, not a known bot. */
export function countableAgent(ua: string | null | undefined): boolean {
  if (!ua || ua.length < 20 || ua.length > 1000) return false;
  if (BOT_UA.test(ua)) return false;
  return /mozilla\/|opera\//i.test(ua);
}

/** A beacon must come from the site's own pages. */
export function sameOrigin(origin: string | null, siteOrigin: string): boolean {
  return !!origin && origin === siteOrigin;
}

/** The visitor key: hex sha256 of salt, IP, user agent and listing (WebCrypto, Workers and Node). */
export async function visitorKey(salt: string, ip: string, ua: string, listingId: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${salt}\n${ip}\n${ua}\n${listingId}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type ListingReach = { views: number; visitors: number; tries: number; agents: number };
export const EMPTY_REACH: ListingReach = { views: 0, visitors: 0, tries: 0, agents: 0 };

/** Folds totalsSql rows into one ListingReach per listing. */
export function foldTotals(rows: { listing_id: string; event: string; n: number }[]): Map<string, ListingReach> {
  const out = new Map<string, ListingReach>();
  const key: Record<string, keyof ListingReach> = { view: "views", visitor: "visitors", try: "tries", agent: "agents" };
  for (const r of rows) {
    const k = key[r.event];
    if (!k) continue;
    const cur = out.get(r.listing_id) ?? { ...EMPTY_REACH };
    cur[k] += Number(r.n) || 0;
    out.set(r.listing_id, cur);
  }
  return out;
}
