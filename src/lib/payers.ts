/**
 * Real-payer metrics: pure pieces, shared by the chain indexer (lib/server/chainIndex) and
 * the marketplace. No I/O here, so every rule is unit-tested.
 *
 * A "real payer" of a listing is a wallet that paid one of its payout addresses with an
 * x402 payment (USDG transferWithAuthorization) and is not the seller's own: not the seller
 * wallet and not the payout wallet of any listing by the same seller.
 */

/** keccak256("Transfer(address,address,uint256)") */
export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** keccak256("AuthorizationUsed(address,bytes32)"), emitted by USDG for every EIP-3009 transfer. */
export const AUTHORIZATION_USED_TOPIC = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
/** A block just before x402Fi's first settlement (2026-11-08, block 109,561,513). */
export const INDEX_START_BLOCK = 109_561_000;
/**
 * Blocks per eth_getLogs call when no dedicated key can do a backfill: 1M blocks (~30 hours)
 * answered in ~0.4 s on 2026-12-05. Alchemy caps eth_getLogs at 10,000 blocks from 2027-02-01,
 * so backfills go through its Transfers API instead (backfillPayments) whenever the key is set.
 */
export const CHUNK_BLOCKS = 1_000_000;
/** A listing shows its payer numbers (and sorts by them) only from this many real payers. */
export const MIN_PAYERS_SHOWN = 3;

export interface RawLog {
  transactionHash: string;
  logIndex: string | number;
  blockNumber: string | number;
  topics: string[];
  data: string;
}

export interface ChainPayment {
  txHash: string;
  logIndex: number;
  blockNumber: number;
  payer: string;
  payTo: string;
  amountAtomic: string;
}

const topicAddress = (t: string | undefined) => (t && t.length === 66 ? ("0x" + t.slice(26)).toLowerCase() : null);
const num = (v: string | number) => (typeof v === "number" ? v : Number(BigInt(v)));

/**
 * The x402 payments among USDG Transfer logs: a Transfer counts only when its sender used an
 * EIP-3009 authorization in the same transaction. That drops plain transfers (a seller moving
 * their own funds) and a contract passing money on (the HoodFi registrar paying the Safe).
 */
export function matchX402Transfers(transfers: RawLog[], authorizations: RawLog[]): ChainPayment[] {
  const authorizers = new Map<string, Set<string>>();
  for (const a of authorizations) {
    if (a.topics[0]?.toLowerCase() !== AUTHORIZATION_USED_TOPIC) continue;
    const who = topicAddress(a.topics[1]);
    if (!who) continue;
    const tx = a.transactionHash.toLowerCase();
    if (!authorizers.has(tx)) authorizers.set(tx, new Set());
    authorizers.get(tx)!.add(who);
  }
  const out: ChainPayment[] = [];
  for (const t of transfers) {
    if (t.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
    const from = topicAddress(t.topics[1]);
    const to = topicAddress(t.topics[2]);
    if (!from || !to || from === to) continue;
    if (!authorizers.get(t.transactionHash.toLowerCase())?.has(from)) continue;
    let amount: bigint;
    try { amount = BigInt(t.data); } catch { continue; }
    if (amount <= 0n) continue;
    out.push({ txHash: t.transactionHash.toLowerCase(), logIndex: num(t.logIndex), blockNumber: num(t.blockNumber), payer: from, payTo: to, amountAtomic: amount.toString() });
  }
  return out;
}

/**
 * The next scan: the addresses furthest behind, from just after where they stopped, up to one
 * chunk or the head. A new address starts at INDEX_START_BLOCK and catches up on its own; once
 * level with the rest it is scanned together with them. Null when everything is at the head.
 */
export function nextScan(watch: Array<{ address: string; scannedTo: number }>, head: number, chunk = CHUNK_BLOCKS): { addresses: string[]; fromBlock: number; toBlock: number } | null {
  if (!watch.length) return null;
  const lowest = Math.min(...watch.map((w) => w.scannedTo));
  if (lowest >= head) return null;
  const fromBlock = lowest + 1;
  return { addresses: watch.filter((w) => w.scannedTo === lowest).map((w) => w.address), fromBlock, toBlock: Math.min(head, fromBlock + chunk - 1) };
}

export interface ListingAddresses {
  id: string;
  seller: string;
  /** The payout wallet and any contract endpoint address: where its buyers' money goes. */
  addresses: string[];
}

export interface PayerStats {
  /** Distinct independent wallets that paid. */
  real: number;
  /** Of those, how many paid more than once. */
  repeat: number;
  /** The named ones, most payments first. */
  named: Array<{ name: string; payments: number }>;
  /** True from MIN_PAYERS_SHOWN real payers: below that nothing is shown and nothing is sorted by. */
  shown: boolean;
}

/** Real-payer numbers per listing. `names`: lower-cased payer address → its name, when it has one. */
export function aggregatePayers(
  payments: Array<Pick<ChainPayment, "payer" | "payTo"> & { n?: number }>,
  listings: ListingAddresses[],
  names: Map<string, string>,
  minShown = MIN_PAYERS_SHOWN,
  /** Wallets that never count as payers anywhere: x402Fi's operator, who runs several sellers. */
  excluded: ReadonlySet<string> = new Set(),
): Map<string, PayerStats> {
  // Every wallet a seller uses: their sign-in wallet and the payout wallets of all their listings.
  const own = new Map<string, Set<string>>();
  for (const l of listings) {
    const s = l.seller.toLowerCase();
    if (!own.has(s)) own.set(s, new Set([s]));
  }
  for (const l of listings) {
    const payout = l.addresses[0]?.toLowerCase();
    if (payout) own.get(l.seller.toLowerCase())!.add(payout);
  }
  const byAddress = new Map<string, Map<string, number>>();
  for (const p of payments) {
    const to = p.payTo.toLowerCase();
    if (!byAddress.has(to)) byAddress.set(to, new Map());
    const m = byAddress.get(to)!;
    m.set(p.payer.toLowerCase(), (m.get(p.payer.toLowerCase()) ?? 0) + (p.n ?? 1));
  }
  const out = new Map<string, PayerStats>();
  for (const l of listings) {
    const mine = own.get(l.seller.toLowerCase())!;
    const counts = new Map<string, number>();
    for (const a of new Set(l.addresses.map((x) => x.toLowerCase()))) {
      for (const [payer, n] of byAddress.get(a) ?? []) {
        if (mine.has(payer) || excluded.has(payer)) continue;
        counts.set(payer, (counts.get(payer) ?? 0) + n);
      }
    }
    const named = [...counts]
      .filter(([payer]) => names.has(payer))
      .map(([payer, n]) => ({ name: names.get(payer)!, payments: n }))
      .sort((a, b) => b.payments - a.payments || a.name.localeCompare(b.name));
    out.set(l.id, { real: counts.size, repeat: [...counts.values()].filter((n) => n > 1).length, named, shown: counts.size >= minShown });
  }
  return out;
}

/** Payee names from x402Fi's partner registries (HoodFi Names, x402 Identity Hub): the Featured row. */
export function isPartnerRegistryName(name: string | null | undefined): boolean {
  return !!name && /\.(hoodfi|402api|402bot|402mcp)\.eth$/i.test(name.trim());
}

/** The marketplace's default order: named payers, then real payers, counted only once shown. */
export function payerSortKey(s: PayerStats | null | undefined): [number, number] {
  return s?.shown ? [s.named.length, s.real] : [0, 0];
}

/** OPERATOR_WALLETS ("0xabc…, 0xdef…") as a lower-cased set; anything that is not an address is ignored. */
export function parseWalletList(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(/[\s,]+/).map((a) => a.trim().toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)));
}

/** The JSON-RPC calls a backfill needs: the Transfers API (Alchemy's method, which Blockhash serves too) and receipts. */
export type RpcRequest = (method: string, params: unknown[]) => Promise<unknown>;
/** Many calls of one method in one HTTP request (JSON-RPC batch), results in order. Throws if any fails. */
export type RpcBatch = (method: string, paramsList: unknown[][]) => Promise<unknown[]>;

/** Receipts per batch: one Worker subrequest each, however many payments a seller has. */
export const RECEIPTS_PER_BATCH = 100;

/** Transfers API pages read per address in one backfill. 1,000 transfers a page. */
export const MAX_TRANSFER_PAGES = 20;

/**
 * Every x402 payment of `token` to `addresses` between two blocks, without eth_getLogs.
 *
 * Alchemy's Transfers API (`alchemy_getAssetTransfers`) lists the token transfers to an
 * address across any range; each transaction's receipt then carries the Transfer and
 * AuthorizationUsed logs that matchX402Transfers judges, exactly as a log scan would have.
 * Throws on any failed call or an unfinished listing, so the caller never marks blocks scanned
 * that were not.
 */
export async function backfillPayments(
  request: RpcRequest,
  token: string,
  addresses: string[],
  fromBlock: number,
  toBlock: number,
  batch: RpcBatch = (method, list) => Promise.all(list.map((params) => request(method, params))),
): Promise<ChainPayment[]> {
  const txs = new Set<string>();
  for (const address of addresses) {
    let pageKey: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_TRANSFER_PAGES) throw new Error(`backfill: over ${MAX_TRANSFER_PAGES} pages of transfers to ${address}`);
      const r = (await request("alchemy_getAssetTransfers", [{
        fromBlock: `0x${fromBlock.toString(16)}`,
        toBlock: `0x${toBlock.toString(16)}`,
        toAddress: address,
        contractAddresses: [token],
        category: ["erc20"],
        withMetadata: false,
        excludeZeroValue: true,
        maxCount: "0x3e8",
        ...(pageKey ? { pageKey } : {}),
      }])) as { transfers?: Array<{ hash?: string }>; pageKey?: string };
      if (!r || !Array.isArray(r.transfers)) throw new Error("backfill: malformed Transfers API answer");
      for (const t of r.transfers) if (typeof t.hash === "string") txs.add(t.hash.toLowerCase());
      if (!r.pageKey) break;
      pageKey = r.pageKey;
    }
  }
  const want = new Set(addresses.map((a) => a.toLowerCase()));
  const tokenLc = token.toLowerCase();
  const out: ChainPayment[] = [];
  const hashes = [...txs];
  const receipts: unknown[] = [];
  for (let i = 0; i < hashes.length; i += RECEIPTS_PER_BATCH)
    receipts.push(...(await batch("eth_getTransactionReceipt", hashes.slice(i, i + RECEIPTS_PER_BATCH).map((h) => [h]))));
  for (const [i, tx] of hashes.entries()) {
    const receipt = receipts[i] as { status?: string; logs?: RawLog[] } | null;
    if (!receipt || !Array.isArray(receipt.logs)) throw new Error(`backfill: no receipt for ${tx}`);
    if (receipt.status !== "0x1") continue;
    const logs = receipt.logs.filter((l) => (l as RawLog & { address?: string }).address?.toLowerCase() === tokenLc);
    const transfers = logs.filter((l) => l.topics[0]?.toLowerCase() === TRANSFER_TOPIC);
    const auths = logs.filter((l) => l.topics[0]?.toLowerCase() === AUTHORIZATION_USED_TOPIC);
    for (const p of matchX402Transfers(transfers, auths)) if (want.has(p.payTo)) out.push(p);
  }
  return out;
}
