import "server-only";
import { createPublicClient, fallback, getAddress, http, pad, type PublicClient } from "viem";
import { inArray } from "drizzle-orm";
import { listings, services } from "@/db/schema";
import { robinhood, ROBINHOOD_RPC_DIRECT, USDG } from "@/lib/chains";
import { parseContractConfig } from "@/lib/x402/contract";
import {
  aggregatePayers,
  AUTHORIZATION_USED_TOPIC,
  INDEX_START_BLOCK,
  matchX402Transfers,
  nextScan,
  parseWalletList,
  TRANSFER_TOPIC,
  type ListingAddresses,
  type PayerStats,
  type RawLog,
} from "@/lib/payers";
import { mainnetClient } from "./clients";
import { db, type AppEnv } from "./env";
import type { PublicListing } from "./queries";

/**
 * Reads x402 payments to listed payout wallets from Robinhood Chain into chain_payments, and
 * names their payers into payer_names. Started in the background by marketplace visits, at most
 * once an hour (Hector, 2026-12-05: keep the paid RPC key's load low). A run is ~2 log reads
 * once caught up; the first backfill since INDEX_START_BLOCK is ~45, spread over a few runs.
 */

const THROTTLE_KEY = "chainindex:last-run";
const THROTTLE_SECONDS = 3600;
/** Log reads per run (two per scan), so one run stays well inside waitUntil's time. */
const MAX_SCANS_PER_RUN = 30;
/** Stay this many blocks (~5 s) behind the head. */
const CONFIRMATIONS = 50;
/** Payers named per run; each costs up to two mainnet reads and one HoodFi lookup. */
const NAMES_PER_RUN = 20;
const NAME_TTL_SECONDS = 86_400;
/** The .asi Universal Resolver on Ethereum mainnet (asi-names deployments/mainnet.json). */
const ASI_UNIVERSAL_RESOLVER = "0x862F5eca96515B9F53768800f03509987bf0caCA";
const HOODFI_OWNER_API = "https://ccip.hoodfi-mcp.com/owner";

/** Log reads: INDEXER_RPC_URL first (a free-tier key), then the dedicated key, then the public RPC. */
function indexerClient(e: AppEnv): PublicClient {
  const urls = [e.INDEXER_RPC_URL, e.ROBINHOOD_RPC_URL, ROBINHOOD_RPC_DIRECT].filter(Boolean) as string[];
  return createPublicClient({
    chain: robinhood,
    transport: fallback(urls.map((u) => http(u, { retryCount: 1, retryDelay: 300, timeout: 20_000 })), { rank: false }),
  }) as PublicClient;
}

/** Live and paused listings with every address their buyers pay: the payout wallet and contract endpoints. */
async function watchedListings(e: AppEnv): Promise<ListingAddresses[]> {
  const d = db(e);
  const rows = await d.select({ id: listings.id, seller: listings.seller, payTo: listings.payTo, status: listings.status }).from(listings);
  const svc = rows.length
    ? await d.select({ listingId: services.listingId, contractConfig: services.contractConfig }).from(services).where(inArray(services.listingId, rows.map((r) => r.id)))
    : [];
  return rows
    .filter((r) => r.status === "live" || r.status === "paused")
    .map((r) => ({
      id: r.id,
      seller: r.seller,
      addresses: [r.payTo, ...svc.filter((s) => s.listingId === r.id).map((s) => parseContractConfig(s.contractConfig)?.address).filter((a): a is `0x${string}` => !!a)].map((a) => a.toLowerCase()),
    }));
}

/** Starts a run in the background unless one ran in the last hour. Never throws. */
export async function maybeRunChainIndex(e: AppEnv): Promise<void> {
  try {
    if (await e.KV.get(THROTTLE_KEY)) return;
    // Taken before the run: two visits in the same instant may both run; inserts are idempotent.
    await e.KV.put(THROTTLE_KEY, String(Date.now()), { expirationTtl: THROTTLE_SECONDS });
    await runChainIndex(e);
  } catch (err) {
    console.error(JSON.stringify({ event: "chain_index_error", error: (err as Error).message }));
  }
}

export async function runChainIndex(e: AppEnv): Promise<{ scans: number; payments: number; named: number }> {
  const watched = [...new Set((await watchedListings(e)).flatMap((l) => l.addresses))];
  if (watched.length) {
    await e.DB.batch(watched.map((a) => e.DB.prepare("INSERT OR IGNORE INTO chain_watch (address, scanned_to) VALUES (?, ?)").bind(a, INDEX_START_BLOCK - 1)));
  }
  const client = indexerClient(e);
  const head = Number(await client.getBlockNumber()) - CONFIRMATIONS;
  let scans = 0;
  let found = 0;
  while (scans < MAX_SCANS_PER_RUN) {
    const rows = watched.length
      ? (await e.DB.prepare(`SELECT address, scanned_to FROM chain_watch WHERE address IN (${watched.map(() => "?").join(",")})`).bind(...watched).all<{ address: string; scanned_to: number }>()).results ?? []
      : [];
    const plan = nextScan(rows.map((r) => ({ address: r.address, scannedTo: r.scanned_to })), head);
    if (!plan) break;
    scans++;
    const range = { fromBlock: `0x${plan.fromBlock.toString(16)}`, toBlock: `0x${plan.toBlock.toString(16)}` };
    const [transfers, auths] = (await Promise.all([
      client.request({ method: "eth_getLogs", params: [{ address: USDG.address, topics: [TRANSFER_TOPIC, null, plan.addresses.map((a) => pad(a as `0x${string}`))], ...range }] } as never),
      client.request({ method: "eth_getLogs", params: [{ address: USDG.address, topics: [AUTHORIZATION_USED_TOPIC], ...range }] } as never),
    ])) as [RawLog[], RawLog[]];
    const pays = matchX402Transfers(transfers, auths);
    const stmts = pays.map((p) =>
      e.DB.prepare("INSERT OR IGNORE INTO chain_payments (tx_hash, log_index, block_number, payer, pay_to, amount_atomic) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(p.txHash, p.logIndex, p.blockNumber, p.payer, p.payTo, p.amountAtomic));
    // Rows and the new position in one batch: a failed write never skips blocks.
    stmts.push(e.DB.prepare(`UPDATE chain_watch SET scanned_to = ? WHERE address IN (${plan.addresses.map(() => "?").join(",")})`).bind(plan.toBlock, ...plan.addresses));
    await e.DB.batch(stmts);
    found += pays.length;
  }
  const named = await namePayers(e);
  console.log(JSON.stringify({ event: "chain_index", head, scans, payments: found, named }));
  return { scans, payments: found, named };
}

type NameLookup = { state: "named"; name: string; source: "ens" | "asi" | "hoodfi" } | { state: "none" } | { state: "unknown" };

const SAFE_NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/**
 * A payer's name, tri-state: a failed read is "unknown" and is retried next run, never
 * stored as "no name" (a throttle is not a denial). Order: ENS primary, .asi primary (both
 * checked both ways by the Universal Resolver), then a HoodFi name the wallet holds and
 * that resolves to it. HoodFi names have no reverse record on Robinhood Chain.
 */
export async function lookupPayerName(e: AppEnv, address: string): Promise<NameLookup> {
  const a = getAddress(address);
  const c = mainnetClient(e);
  let failed = false;
  const ens = await c.getEnsName({ address: a }).catch(() => { failed = true; return null; });
  if (ens && SAFE_NAME.test(ens) && ens.length <= 100) return { state: "named", name: ens, source: "ens" };
  const asi = await c.getEnsName({ address: a, universalResolverAddress: ASI_UNIVERSAL_RESOLVER }).catch(() => { failed = true; return null; });
  if (asi && SAFE_NAME.test(asi) && asi.endsWith(".asi") && asi.length <= 100) return { state: "named", name: asi, source: "asi" };
  try {
    const r = await fetch(`${HOODFI_OWNER_API}/${a}/names`, { signal: AbortSignal.timeout(6_000), headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`hoodfi ${r.status}`);
    const j = (await r.json()) as { names?: Array<{ name?: unknown; addr?: unknown; resolves?: unknown }> };
    const held = (j.names ?? []).find((n) =>
      typeof n.name === "string" && n.name.endsWith(".hoodfi.eth") && SAFE_NAME.test(n.name) && n.name.length <= 100 &&
      n.resolves === true && typeof n.addr === "string" && n.addr.toLowerCase() === address.toLowerCase());
    if (held) return { state: "named", name: held.name as string, source: "hoodfi" };
  } catch {
    failed = true;
  }
  return failed ? { state: "unknown" } : { state: "none" };
}

/** Names payers seen on chain that have no name row yet or whose row is a day old. */
async function namePayers(e: AppEnv): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const due = (await e.DB.prepare(
    `SELECT DISTINCT p.payer AS address FROM chain_payments p LEFT JOIN payer_names n ON n.address = p.payer
     WHERE n.address IS NULL OR n.checked_at < ? LIMIT ?`,
  ).bind(now - NAME_TTL_SECONDS, NAMES_PER_RUN).all<{ address: string }>()).results ?? [];
  let named = 0;
  const operator = parseWalletList(e.OPERATOR_WALLETS);
  for (const { address } of due) {
    if (operator.has(address)) continue; // never shown, so never looked up
    const r = await lookupPayerName(e, address);
    if (r.state === "unknown") continue;
    await e.DB.prepare("INSERT OR REPLACE INTO payer_names (address, state, name, source, checked_at) VALUES (?, ?, ?, ?, ?)")
      .bind(address, r.state, r.state === "named" ? r.name : null, r.state === "named" ? r.source : null, now).run();
    if (r.state === "named") named++;
  }
  return named;
}

/**
 * Real-payer numbers for the given listings, from what the indexer stored. Every listing in
 * the database feeds the "seller's own wallets" exclusion, not just the ones asked for.
 * Never throws: on a read failure the marketplace renders without numbers.
 */
export async function payerStatsFor(e: AppEnv, wanted: PublicListing[]): Promise<Map<string, PayerStats>> {
  try {
    const all = await db(e).select({ id: listings.id, seller: listings.seller, payTo: listings.payTo }).from(listings);
    const asked = new Set(wanted.map((l) => l.id));
    const entries: ListingAddresses[] = [
      ...wanted.map((l) => ({
        id: l.id,
        seller: l.seller,
        addresses: [l.payTo, ...l.services.map((s) => parseContractConfig(s.contractConfig)?.address).filter((a): a is `0x${string}` => !!a)].map((a) => a.toLowerCase()),
      })),
      ...all.filter((l) => !asked.has(l.id)).map((l) => ({ id: l.id, seller: l.seller, addresses: [l.payTo.toLowerCase()] })),
    ];
    const pays = (await e.DB.prepare("SELECT payer, pay_to AS payTo, count(*) AS n FROM chain_payments GROUP BY payer, pay_to").all<{ payer: string; payTo: string; n: number }>()).results ?? [];
    const names = (await e.DB.prepare("SELECT address, name FROM payer_names WHERE state = 'named' AND name IS NOT NULL").all<{ address: string; name: string }>()).results ?? [];
    const stats = aggregatePayers(pays, entries, new Map(names.map((n) => [n.address, n.name])), undefined, parseWalletList(e.OPERATOR_WALLETS));
    for (const id of stats.keys()) if (!asked.has(id)) stats.delete(id);
    return stats;
  } catch (err) {
    console.error("payerStatsFor", err);
    return new Map();
  }
}
