import { and, eq } from "drizzle-orm";
import { listings } from "@/db/schema";
import { db, envAsync } from "@/lib/server/env";
import { bump, later, recordView } from "@/lib/server/stats";
import { countableAgent, isBeaconEvent, sameOrigin } from "@/lib/stats";

/**
 * Listing stats beacon: POST {"slug", "event": "view" | "try"} from x402Fi's own pages.
 * Always 204, counted or not, so a page never waits on it or learns anything from it.
 */
export async function POST(req: Request) {
  const done = new Response(null, { status: 204 });
  if (!sameOrigin(req.headers.get("origin"), new URL(req.url).origin)) return done;
  const ua = req.headers.get("user-agent");
  if (!countableAgent(ua)) return done;
  const raw = await req.text().catch(() => "");
  if (raw.length > 300) return done;
  let body: { slug?: unknown; event?: unknown };
  try { body = JSON.parse(raw); } catch { return done; }
  const { slug, event } = body;
  if (typeof slug !== "string" || !/^[a-z0-9-]{1,100}$/.test(slug) || !isBeaconEvent(event)) return done;

  const e = await envAsync();
  const [l] = await db(e).select({ id: listings.id }).from(listings).where(and(eq(listings.slug, slug), eq(listings.status, "live"))).limit(1);
  if (!l) return done;
  const ip = req.headers.get("cf-connecting-ip") ?? "";
  later(event === "view" ? recordView(e, l.id, ip, ua!) : bump(e, l.id, "try"));
  return done;
}
