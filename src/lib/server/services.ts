import "server-only";
import { and, eq } from "drizzle-orm";
import { listings, services } from "@/db/schema";
import { usdToAtomic, MIN_PRICE_ATOMIC, MIN_PRICE_LABEL } from "@/lib/x402/money";
import { normalizePath } from "@/lib/gateway/services";
import { db, envAsync } from "./env";
import { currentSeller } from "./session";

export interface ServiceInput {
  name?: string;
  summary?: string;
  method?: string;
  path?: string;
  pricing?: "free" | "fixed" | "quote" | "native";
  exampleBody?: string | null;
  acceptsFile?: boolean;
  price?: string | null;
  /** "minute" only for a native endpoint, whose own server charges the rate times the minutes asked for. */
  priceUnit?: "call" | "minute";
  quotePath?: string | null;
  maxPrice?: string | null;
  exampleRequest?: string | null;
  exampleResponse?: string | null;
  sortOrder?: number;
  status?: "live" | "paused";
}

type Patch = Partial<typeof services.$inferInsert>;

const MAX_PRICE = 1_000_000_000n; // $1,000

/** Validates a full service (create) or a partial one merged onto the current row (edit). */
export function validateService(i: ServiceInput, current?: Patch): { ok: true; value: Patch } | { ok: false; errors: Record<string, string> } {
  const e: Record<string, string> = {};
  const out: Patch = {};
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const merged = { ...current } as Patch;

  if (i.name !== undefined) {
    if (s(i.name).length < 2 || s(i.name).length > 60) e.name = "Use 2 to 60 characters.";
    out.name = s(i.name);
  }
  if (i.summary !== undefined) {
    if (s(i.summary).length > 200) e.summary = "Keep it under 200 characters.";
    out.summary = s(i.summary);
  }
  if (i.method !== undefined) {
    if (!["GET", "POST"].includes(i.method)) e.method = "GET or POST.";
    out.method = i.method;
  }
  if (i.path !== undefined) {
    const p = normalizePath(s(i.path));
    if (!/^\/[A-Za-z0-9._~\-/]*$/.test(p) || p.length > 120) e.path = "Use a plain path like /register (letters, numbers, - _ . / only).";
    out.path = p;
  }
  if (i.pricing !== undefined) {
    if (!["free", "fixed", "quote", "native"].includes(i.pricing)) e.pricing = "Pick free, fixed, quoted or already-x402.";
    out.pricing = i.pricing;
  }
  const money = (k: "price" | "maxPrice", v: string | null | undefined) => {
    if (v === undefined) return undefined;
    if (v === null || s(v) === "") return null;
    try {
      const a = usdToAtomic(s(v));
      if (a < MIN_PRICE_ATOMIC) e[k] = `Minimum is ${MIN_PRICE_LABEL}.`;
      else if (a > MAX_PRICE) e[k] = "Maximum is $1,000.";
      return a.toString();
    } catch (err) {
      e[k] = (err as Error).message;
      return undefined;
    }
  };
  if (i.priceUnit !== undefined) {
    if (i.priceUnit !== "call" && i.priceUnit !== "minute") e.priceUnit = "Per call or per minute.";
    out.priceUnit = i.priceUnit;
  }
  const price = money("price", i.price);
  if (price !== undefined) out.priceAtomic = price;
  const max = money("maxPrice", i.maxPrice);
  if (max !== undefined) out.maxPriceAtomic = max;
  if (i.quotePath !== undefined) {
    const qp = s(i.quotePath) ? normalizePath(s(i.quotePath)) : null;
    if (qp && (!/^\/[A-Za-z0-9._~\-/]*$/.test(qp) || qp.length > 120)) e.quotePath = "Use a plain path like /quote/register.";
    out.quotePath = qp;
  }
  if (i.exampleRequest !== undefined) {
    // A bare "token=0x…" is a query: store it as "?token=0x…" so every reader agrees.
    const ex = s(i.exampleRequest).slice(0, 300);
    out.exampleRequest = (ex && !ex.startsWith("?") && !ex.includes("/") && ex.includes("=") ? `?${ex}` : ex) || null;
  }
  if (i.exampleResponse !== undefined) {
    const r = s(i.exampleResponse);
    // Plain text is fine; text that looks like JSON must parse (agents read it as the output example).
    if (r && /^[[{]/.test(r)) { try { JSON.parse(r); } catch { e.exampleResponse = "This looks like JSON but does not parse. Paste the response exactly as your API returns it."; } }
    if (r.length > 4000) e.exampleResponse = "Keep the example under 4,000 characters.";
    out.exampleResponse = r || null;
  }
  if (i.exampleBody !== undefined) {
    const b = s(i.exampleBody);
    if (b) { try { JSON.parse(b); } catch { e.exampleBody = "Must be valid JSON."; } }
    out.exampleBody = b ? b.slice(0, 4000) : null;
  }
  if (i.acceptsFile !== undefined) out.acceptsFile = i.acceptsFile === true;
  if (i.sortOrder !== undefined) out.sortOrder = Math.max(0, Math.min(999, Math.floor(Number(i.sortOrder) || 0)));
  if (i.status !== undefined) {
    if (!["live", "paused"].includes(i.status)) e.status = "live or paused.";
    out.status = i.status;
  }

  // Cross-field rules on the merged result.
  Object.assign(merged, out);
  if (!merged.name) e.name ??= "Name the endpoint.";
  // Only a POST carries a body, so only a POST can take a file. Switching to GET clears it.
  if (merged.acceptsFile && merged.method !== "POST") {
    if (i.acceptsFile === true) e.acceptsFile ??= "Only a POST endpoint can take a file.";
    else out.acceptsFile = false;
  }
  // x402Fi's gateway charges one fixed amount per request, so "per minute" would be a false label on
  // anything it settles. Only a native endpoint (the seller's own 402 prices minutes x rate) can use it.
  if (merged.priceUnit === "minute" && merged.pricing !== "native") {
    if (i.priceUnit === "minute") e.priceUnit ??= "Only an endpoint that already speaks x402 can charge per minute: x402Fi's gateway charges a fixed price per call.";
    else out.priceUnit = "call";
  }
  if (merged.pricing === "fixed" && !merged.priceAtomic) e.price ??= "Set a price per call.";
  if (merged.pricing === "quote") {
    if (!merged.maxPriceAtomic) e.maxPrice ??= "Set the most a single call can cost. Buyers see this ceiling.";
    if (!merged.quotePath) e.quotePath ??= "Set the path x402Fi asks for the price.";
  }
  if (Object.keys(e).length) return { ok: false, errors: e };
  return { ok: true, value: out };
}

/** The signed-in seller's listing, or null. */
export async function ownedListing(listingId: string) {
  const seller = await currentSeller();
  if (!seller) return { seller: null, listing: null } as const;
  const d = db(await envAsync());
  const listing = await d.query.listings.findFirst({ where: and(eq(listings.id, listingId), eq(listings.seller, seller)) });
  return { seller, listing: listing ?? null } as const;
}
