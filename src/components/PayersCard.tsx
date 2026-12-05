import type { PayerStats } from "@/lib/payers";

const NAMES_SHOWN = 12;

/** Real payers of a listing, read from Robinhood Chain. Renders nothing until the listing has enough to show. */
export function PayersCard({ stats }: { stats: PayerStats | undefined }) {
  if (!stats?.shown) return null;
  const unnamed = stats.real - stats.named.length;
  return (
    <div className="card p-5">
      <div className="eyebrow">Real payers</div>
      <p className="mt-2 text-sm">
        <span className="display text-3xl">{stats.real.toLocaleString()}</span>
        <span className="ml-2 text-ink-2">wallets paid</span>
      </p>
      <dl className="mt-2 divide-y divide-line text-sm">
        <div className="flex justify-between py-2"><dt className="text-ink-3">With a name</dt><dd>{stats.named.length.toLocaleString()}</dd></div>
        <div className="flex justify-between py-2"><dt className="text-ink-3">Paid more than once</dt><dd>{stats.repeat.toLocaleString()}</dd></div>
      </dl>
      {stats.named.length > 0 && (
        <ul className="mt-3 space-y-1">
          {stats.named.slice(0, NAMES_SHOWN).map((n) => (
            <li key={n.name} className="flex justify-between gap-3 font-mono text-xs">
              <span className="truncate">{n.name}</span>
              <span className="shrink-0 text-ink-3">{n.payments.toLocaleString()} {n.payments === 1 ? "payment" : "payments"}</span>
            </li>
          ))}
          {stats.named.length > NAMES_SHOWN && <li className="text-xs text-ink-3">and {(stats.named.length - NAMES_SHOWN).toLocaleString()} more named</li>}
        </ul>
      )}
      {unnamed > 0 && <p className="mt-2 text-xs text-ink-3">+ {unnamed.toLocaleString()} {unnamed === 1 ? "wallet" : "wallets"} without a name</p>}
      <p className="mt-3 text-xs text-ink-3">
        Counted from x402 payments in USDG to this listing&apos;s payout wallet on Robinhood Chain, including ones made outside x402Fi.
        The seller&apos;s own wallets never count. A name is an ENS or .asi primary name, or a HoodFi name the wallet holds. Updated hourly.
      </p>
    </div>
  );
}

/** One line for a market card: "31 real payers · 9 named". */
export function PayersLine({ stats }: { stats: PayerStats | undefined }) {
  if (!stats?.shown) return null;
  return (
    <div className="mt-2 font-mono text-xs text-ink-3">
      {stats.real.toLocaleString()} real payers{stats.named.length ? ` · ${stats.named.length.toLocaleString()} named` : ""}
    </div>
  );
}
