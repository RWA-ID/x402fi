import "server-only";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { listings, payments, services, type Listing, type Service } from "@/db/schema";
import { db, envAsync } from "./env";
import { publicReviews } from "./reviews";
import type { PublicReview } from "@/lib/reviews";

export type PublicService = Omit<Service, "quotePath" | "createdAt" | "updatedAt"> & {
  /** HEY Research Lab review, public face only (see lib/reviews). Absent = none. */
  review?: PublicReview;
};
// textScan is internal review data: never in a public listing.
export type PublicListing = Omit<Listing, "upstreamSecret" | "upstreamUrl" | "textScan"> & {
  calls: number;
  services: PublicService[];
  /** Cheapest live paid price, or null when every live endpoint is free. */
  fromAtomic: string | null;
  /** What fromAtomic buys: a call, or a minute of a seller's time. */
  fromUnit: "call" | "minute";
  hasFree: boolean;
  hasQuote: boolean;
};

const publicCols = {
  id: listings.id, slug: listings.slug, seller: listings.seller, name: listings.name, summary: listings.summary,
  description: listings.description, category: listings.category, method: listings.method, priceAtomic: listings.priceAtomic,
  payTo: listings.payTo, identityName: listings.identityName, dailyCapAtomic: listings.dailyCapAtomic,
  exampleRequest: listings.exampleRequest, exampleResponse: listings.exampleResponse, status: listings.status,
  logoUrl: listings.logoUrl, websiteUrl: listings.websiteUrl, xHandle: listings.xHandle,
  createdAt: listings.createdAt, updatedAt: listings.updatedAt,
};

/**
 * Settled payments per listing. Written with explicit aliases: interpolating
 * ${payments.listingId} / ${listings.id} here makes drizzle emit bare
 * "listing_id" = "id", which inside the subquery both resolve to payments,
 * so every listing counted 0 (found 2026-11-08 after the first two payments).
 */
const callsCol = sql<number>`(select count(*) from "payments" "p" where "p"."listing_id" = "listings"."id" and "p"."status" = 'settled')`;

async function withServices(rows: Array<Omit<PublicListing, "services" | "fromAtomic" | "fromUnit" | "hasFree" | "hasQuote">>): Promise<PublicListing[]> {
  if (!rows.length) return [];
  const svc = await db(await envAsync())
    .select()
    .from(services)
    .where(inArray(services.listingId, rows.map((r) => r.id)))
    .orderBy(asc(services.sortOrder), asc(services.createdAt));
  // A review lookup failing must not take the marketplace down with it.
  const rev = await publicReviews(svc).catch((e) => { console.error("publicReviews", e); return new Map<string, PublicReview>(); });
  return rows.map((r) => {
    const mine: PublicService[] = svc.filter((s) => s.listingId === r.id).map(({ quotePath: _q, createdAt: _c, updatedAt: _u, ...s }) => {
      const review = rev.get(s.id);
      return review ? { ...s, review } : s;
    });
    const live = mine.filter((s) => s.status === "live");
    // A native endpoint keeps the price read from the seller's 402 when it was saved: that is a known price, not a quote.
    const paid = live.filter((s) => (s.pricing === "fixed" || s.pricing === "native") && s.priceAtomic && BigInt(s.priceAtomic) > 0n);
    const quoteFloors = live.filter((s) => s.pricing === "quote" || s.pricing === "contract" || (s.pricing === "native" && !s.priceAtomic)).length;
    const min = paid.length ? paid.reduce((a, b) => (BigInt(b.priceAtomic!) < BigInt(a.priceAtomic!) ? b : a)) : null;
    return {
      ...r,
      services: mine,
      fromAtomic: min ? min.priceAtomic! : null,
      /** The unit of the cheapest price: "minute" for a seller that charges by time. */
      fromUnit: min ? min.priceUnit : ("call" as const),
      hasFree: live.some((s) => s.pricing === "free"),
      hasQuote: quoteFloors > 0,
    };
  });
}

/** Live listings, or [] if the DB is unreachable (pages still render). */
export async function liveListings(limit = 60): Promise<PublicListing[]> {
  try {
    const rows = await db(await envAsync())
      .select({ ...publicCols, calls: callsCol })
      .from(listings)
      .where(eq(listings.status, "live"))
      .orderBy(desc(callsCol), desc(listings.createdAt))
      .limit(limit);
    return await withServices(rows);
  } catch (e) {
    console.error("liveListings", e);
    return [];
  }
}

export async function listingBySlug(slug: string): Promise<PublicListing | null> {
  const [row] = await db(await envAsync())
    .select({ ...publicCols, calls: callsCol })
    .from(listings)
    .where(eq(listings.slug, slug))
    .limit(1);
  if (!row) return null;
  return (await withServices([row]))[0];
}

/**
 * The seller's base URL, but ONLY for a listing with live native endpoints, where buyers
 * call that URL themselves. For proxied listings the upstream stays private.
 */
export async function nativeBaseUrl(listing: PublicListing): Promise<string | null> {
  if (!listing.services.some((s) => s.status === "live" && s.pricing === "native")) return null;
  const [row] = await db(await envAsync()).select({ u: listings.upstreamUrl }).from(listings).where(eq(listings.id, listing.id)).limit(1);
  return row?.u ?? null;
}
