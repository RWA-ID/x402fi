"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { ListingCard, isReviewed } from "@/components/ListingCard";
import type { PublicListing } from "@/lib/server/queries";
import type { CardListing } from "@/lib/server/payeeBadges";
import { isPartnerRegistryName, payerSortKey } from "@/lib/payers";

export function MarketBrowser({ rows }: { rows: CardListing[] }) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("All");
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [reviewedOnly, setReviewedOnly] = useState(false);
  const [sort, setSort] = useState<"popular" | "price" | "new">("popular");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); input.current?.focus(); }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  const cats = useMemo(() => ["All", ...Array.from(new Set(rows.map((r) => r.category))).sort()], [rows]);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    const out = rows.filter((r) =>
      (cat === "All" || r.category === cat) &&
      (!verifiedOnly || r.payeeVerified === true) &&
      (!reviewedOnly || isReviewed(r)) &&
      (!t || `${r.name} ${r.summary} ${r.description} ${r.identityName ?? ""}`.toLowerCase().includes(t)));
    // Free-only listings sort first; quote-only last.
    const key = (r: PublicListing) => (r.fromAtomic ? BigInt(r.fromAtomic) : r.hasQuote ? 10n ** 18n : 0n);
    if (sort === "price") out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    if (sort === "new") out.sort((a, b) => b.createdAt - a.createdAt);
    // Default order: named payers, then real payers (both only once a listing shows them), then
    // an independent HEY review, then a verified payee. Stable, so "most used" holds within ties.
    if (sort === "popular") out.sort(byDefaultOrder);
    return out;
  }, [rows, q, cat, verifiedOnly, reviewedOnly, sort]);
  // Featured: verified payee names from HoodFi Names or the x402 Identity Hub, which share
  // x402Fi's founder. Labelled as such; the ranked list below is not affected by it.
  const featured = useMemo(
    () => rows.filter((r) => r.payeeVerified === true && isPartnerRegistryName(r.identityName)).sort(byDefaultOrder),
    [rows],
  );
  const browsing = sort === "popular" && !q.trim() && cat === "All" && !verifiedOnly && !reviewedOnly;

  return (
    <>
      <div className="mt-8 flex flex-col gap-3 md:flex-row md:items-center">
        <div className="relative flex-1">
          <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search services…" className="field !font-sans pr-14" aria-label="Search services" />
          <kbd className="absolute right-3 top-1/2 -translate-y-1/2 rounded border border-line px-1.5 font-mono text-[0.7rem] text-ink-3">⌘K</kbd>
        </div>
        <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} className="field !w-auto !font-sans" aria-label="Sort">
          <option value="popular">Most used</option>
          <option value="price">Lowest price</option>
          <option value="new">Newest</option>
        </select>
        <label className="flex items-center gap-2 text-sm text-ink-2">
          <input type="checkbox" checked={verifiedOnly} onChange={(e) => setVerifiedOnly(e.target.checked)} className="h-4 w-4 accent-[var(--forest)]" />
          Verified payees only
        </label>
        {rows.some(isReviewed) && <label className="flex items-center gap-2 text-sm text-ink-2">
          <input type="checkbox" checked={reviewedOnly} onChange={(e) => setReviewedOnly(e.target.checked)} className="h-4 w-4 accent-[var(--forest)]" />
          Independently reviewed
        </label>}
      </div>
      <div className="mt-4 flex gap-2 overflow-x-auto pb-1">
        {cats.map((c) => (
          <button key={c} onClick={() => setCat(c)} className={`shrink-0 rounded-full border px-3.5 py-1.5 text-sm ${cat === c ? "border-ink bg-ink text-bg" : "border-line text-ink-2 hover:border-ink-3"}`}>{c}</button>
        ))}
      </div>
      {browsing && featured.length > 0 && (
        <section className="mt-8" aria-labelledby="featured-heading">
          <h2 id="featured-heading" className="eyebrow">Featured</h2>
          <p className="mt-1 text-sm text-ink-3">
            Services paid to a verified name from HoodFi Names or the x402 Identity Hub, registries run by x402Fi&apos;s founder.
            Featuring is not a ranking: the list below is ordered by real payers.
          </p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {featured.map((l) => <ListingCard key={l.id} l={l} />)}
          </div>
          <h2 className="eyebrow mt-10">All services</h2>
        </section>
      )}
      <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {shown.map((l) => <ListingCard key={l.id} l={l} />)}
      </div>
      {!shown.length && <div className="card mt-6 p-10 text-center text-ink-2">No services match. Try another search.</div>}
    </>
  );
}

function byDefaultOrder(a: CardListing, b: CardListing): number {
  const [an, ar] = payerSortKey(a.payers);
  const [bn, br] = payerSortKey(b.payers);
  const rank = (r: CardListing) => (isReviewed(r) ? 2 : 0) + (r.payeeVerified ? 1 : 0);
  return bn - an || br - ar || rank(b) - rank(a);
}
