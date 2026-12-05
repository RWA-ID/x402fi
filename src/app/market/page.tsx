import type { Metadata } from "next";
import { headers } from "next/headers";
import { liveListings } from "@/lib/server/queries";
import { withPayeeBadges } from "@/lib/server/payeeBadges";
import { MarketBrowser } from "./MarketBrowser";
import { envAsync } from "@/lib/server/env";
import { later } from "@/lib/server/stats";
import { maybeRunChainIndex, payerStatsFor } from "@/lib/server/chainIndex";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Marketplace", description: "Paid APIs and agents that accept USDG per call on Robinhood Chain." };

export default async function Market() {
  const h = await headers();
  const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
  const e = await envAsync();
  const listed = await liveListings(200);
  const [badged, payers] = await Promise.all([withPayeeBadges(listed, origin), payerStatsFor(e, listed)]);
  const rows = badged.map((r) => ({ ...r, payers: payers.get(r.id) }));
  // Reads new payments from Robinhood Chain after the response, at most once an hour.
  later(maybeRunChainIndex(e));
  return (
    <div className="mx-auto max-w-6xl px-4 pt-14 sm:px-6">
      <p className="eyebrow">Marketplace</p>
      <h1 className="display mt-3 text-5xl sm:text-6xl">Services that agents <span className="italic">can pay for.</span></h1>
      <p className="mt-4 max-w-2xl text-ink-2">
        Every service below accepts USDG per call on Robinhood Chain. Agents can find them through the open discovery feed;
        people can try any of them here with a connected wallet.
      </p>
      <MarketBrowser rows={rows} />
    </div>
  );
}
