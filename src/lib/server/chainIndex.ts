import "server-only";
import { createPublicClient, fallback, getAddress, http, pad, type PublicClient } from "viem";
import { inArray } from "drizzle-orm";
import { listings, services } from "@/db/schema";
import { robinhood, ROBINHOOD_RPC_DIRECT, USDG } from "@/lib/chains";
import { parseContractConfig } from "@/lib/x402/contract";
import {
  aggregatePayers,
  AUTHORIZATION_USED_TOPIC,
  backfillPayments,
  INDEX_START_BLOCK,
  matchX402Transfers,
  nextScan,
  parseWalletList,
  TRANSFER_TOPIC,
  type ListingAddresses,
  type PayerStats,
  type RawLog,
  type RpcBatch,
  type RpcRequest,
} from "@/lib/payers";
import { mainnetClient } from "./clients";
import { db, type AppEnv } from "./env";
import type { PublicListing } from "./queries";

/**
 * Reads x402 payments to listed payout wallets from Robinhood Chain into chain_payments, and
 * names their payers into payer_names. Started in the background by marketplace visits, at most
 * once an hour (Hector, 2026-12-05: keep the paid RPC key's load low). Once caught up a run is
 * ~8 log reads on INDEXER_RPC_URL; the backfill since INDEX_START_BLOCK is ~44 on the paid key.
 */

const THROTTLE_KEY = "chainindex:last-run";
const THROTTLE_SECONDS = 3600;
/** Log reads per run (two per scan), so one run stays well inside waitUntil's time. */
const MAX_SCANS_PER_RUN = 30;
/** Stay this many blocks (~5 s) behind the head. */
const CONFIRMATIONS = 50;
/**
 * Payers named per run; each costs up to ~4 outgoing requests (two mainnet reads, a CCIP
 * fetch, one HoodFi lookup). Naming runs on its own visit, never after a scan, so each stays
 * inside a Worker invocation's subrequest budget (the first run's 46 log reads left none:
 * 2026-12-05, 0 of 36 payers named).
 */
const NAMES_PER_RUN = 10;
const NAMES_THROTTLE_KEY = "chainindex:last-names";
const NAMES_THROTTLE_SECONDS = 600;
const NAME_TTL_SECONDS = 86_400;
/** The .asi Universal Resolver on Ethereum mainnet (asi-names deployments/mainnet.json). */
const ASI_UNIVERSAL_RESOLVER = "0x862F5eca96515B9F53768800f03509987bf0caCA";
const HOODFI_OWNER_API = "https://ccip.hoodfi-mcp.com/owner";

/**
 * Two ways to read. Catching up hourly (~33k blocks): eth_getLogs in 10,000-block windows,
 * INDEXER_RPC_URL first (blockhash, free tier, capped at 10,000), then the dedicated key (Alchemy
 * caps eth_getLogs at 10,000 blocks from 2027-02-01). A backfill (a new listing starts at
 * INDEX_START_BLOCK, ~31M blocks back): the dedicated key's Transfers API plus one receipt per
 * transfer (backfillPayments), never a wide eth_getLogs. Without a key, 1M-block reads on the
 * public RPC.
 */
const INDEXER_MAX_BLOCKS = 10_000;
const BACKFILL_WHEN_BEHIND = 50_000;

function liveClient(e: AppEnv): PublicClient {
  return robinhoodLogs([e.INDEXER_RPC_URL, e.ROBINHOOD_RPC_URL, ROBINHOOD_RPC_DIRECT]);
}

/** Only without a dedicated key (local runs): 1M-block reads on the public RPC. */
function backfillClient(e: AppEnv): PublicClient {
  void e;
  return robinhoodLogs([ROBINHOOD_RPC_DIRECT]);
}

function robinhoodLogs(candidates: Array<string | undefined>): PublicClient {
  const urls = candidates.filter(Boolean) as string[];
  return createPublicClient({
    chain: robinhood,
    transport: fallback(urls.map((u) => http(u, { retryCount: 1, retryDelay: 300, timeout: 20_000 })), { rank: false }),
  }) as PublicClient;
}

/** A JSON-RPC batch: one HTTP request for many calls. Throws if any call failed or is missing. */
function rpcBatch(url: string): RpcBatch {
  return async (method, paramsList) => {
    const body = paramsList.map((params, id) => ({ jsonrpc: "2.0", id, method, params }));
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`batch ${method}: HTTP ${res.status}`);
    const out = (await res.json()) as Array<{ id: number; result?: unknown; error?: { message?: string } }>;
    if (!Array.isArray(out)) throw new Error(`batch ${method}: not a batch answer`);
    const byId = new Map(out.map((r) => [r.id, r]));
    return paramsList.map((_, id) => {
      const r = byId.get(id);
      if (!r || r.error || r.result === undefined) throw new Error(`batch ${method}: ${r?.error?.message ?? "missing answer"}`);
      return r.result;
    });
  };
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

/**
 * Background work for one marketplace visit, never both kinds at once: a chain scan when the
 * last was over an hour ago, otherwise naming up to NAMES_PER_RUN payers (every 10 minutes
 * while some are due). Never throws.
 */
export async function maybeRunChainIndex(e: AppEnv): Promise<void> {
  try {
    if (!(await e.KV.get(THROTTLE_KEY))) {
      // Taken before the run: two visits in the same instant may both run; inserts are idempotent.
      await e.KV.put(THROTTLE_KEY, String(Date.now()), { expirationTtl: THROTTLE_SECONDS });
      await runChainIndex(e);
      return;
    }
    if (await e.KV.get(NAMES_THROTTLE_KEY)) return;
    await e.KV.put(NAMES_THROTTLE_KEY, String(Date.now()), { expirationTtl: NAMES_THROTTLE_SECONDS });
    const named = await namePayers(e);
    console.log(JSON.stringify({ event: "chain_index_names", named }));
  } catch (err) {
    console.error(JSON.stringify({ event: "chain_index_error", error: (err as Error).message }));
  }
}

export async function runChainIndex(e: AppEnv): Promise<{ scans: number; payments: number }> {
  const watched = [...new Set((await watchedListings(e)).flatMap((l) => l.addresses))];
  if (watched.length) {
    await e.DB.batch(watched.map((a) => e.DB.prepare("INSERT OR IGNORE INTO chain_watch (address, scanned_to) VALUES (?, ?)").bind(a, INDEX_START_BLOCK - 1)));
  }
  const live = liveClient(e);
  const backfill = backfillClient(e);
  const head = Number(await live.getBlockNumber()) - CONFIRMATIONS;
  let scans = 0;
  let found = 0;
  while (scans < MAX_SCANS_PER_RUN) {
    const rows = watched.length
      ? (await e.DB.prepare(`SELECT address, scanned_to FROM chain_watch WHERE address IN (${watched.map(() => "?").join(",")})`).bind(...watched).all<{ address: string; scanned_to: number }>()).results ?? []
      : [];
    const watch = rows.map((r) => ({ address: r.address, scannedTo: r.scanned_to }));
    const behind = watch.length ? head - Math.min(...watch.map((w) => w.scannedTo)) : 0;
    const catchingUp = behind <= BACKFILL_WHEN_BEHIND;
    // A backfill with a dedicated key reads the whole gap through the Transfers API in one go;
    // anything else is eth_getLogs, at most 10,000 blocks a call while catching up (Alchemy's
    // cap from 2027-02-01, and the indexer RPC's).
    const transfersApi = !catchingUp && !!e.ROBINHOOD_RPC_URL;
    const plan = nextScan(watch, head, transfersApi ? Number.MAX_SAFE_INTEGER : catchingUp ? INDEXER_MAX_BLOCKS : undefined);
    if (!plan) break;
    scans++;
    let pays;
    if (transfersApi) {
      const dedicated = createPublicClient({ chain: robinhood, transport: http(e.ROBINHOOD_RPC_URL!, { retryCount: 2, retryDelay: 500, timeout: 30_000 }) });
      const request: RpcRequest = (method, params) => dedicated.request({ method, params } as never);
      pays = await backfillPayments(request, USDG.address, plan.addresses, plan.fromBlock, plan.toBlock, rpcBatch(e.ROBINHOOD_RPC_URL!));
    } else {
      const client = catchingUp ? live : backfill;
      const range = { fromBlock: `0x${plan.fromBlock.toString(16)}`, toBlock: `0x${plan.toBlock.toString(16)}` };
      const [transfers, auths] = (await Promise.all([
        client.request({ method: "eth_getLogs", params: [{ address: USDG.address, topics: [TRANSFER_TOPIC, null, plan.addresses.map((a) => pad(a as `0x${string}`))], ...range }] } as never),
        client.request({ method: "eth_getLogs", params: [{ address: USDG.address, topics: [AUTHORIZATION_USED_TOPIC], ...range }] } as never),
      ])) as [RawLog[], RawLog[]];
      pays = matchX402Transfers(transfers, auths);
    }
    const stmts = pays.map((p) =>
      e.DB.prepare("INSERT OR IGNORE INTO chain_payments (tx_hash, log_index, block_number, payer, pay_to, amount_atomic) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(p.txHash, p.logIndex, p.blockNumber, p.payer, p.payTo, p.amountAtomic));
    // Rows and the new position in one batch: a failed write never skips blocks.
    stmts.push(e.DB.prepare(`UPDATE chain_watch SET scanned_to = ? WHERE address IN (${plan.addresses.map(() => "?").join(",")})`).bind(plan.toBlock, ...plan.addresses));
    await e.DB.batch(stmts);
    found += pays.length;
  }
  console.log(JSON.stringify({ event: "chain_index", head, scans, payments: found }));
  return { scans, payments: found };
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
async function namePayers(e: AppEnv): Promise<{ named: number; none: number; failed: number }> {
  const now = Math.floor(Date.now() / 1000);
  // Operator wallets are never shown, so never looked up. Random order, so a payer whose
  // lookup keeps failing cannot hold the others back.
  const operator = [...parseWalletList(e.OPERATOR_WALLETS)];
  const due = (await e.DB.prepare(
    `SELECT address FROM (SELECT DISTINCT p.payer AS address FROM chain_payments p LEFT JOIN payer_names n ON n.address = p.payer
       WHERE (n.address IS NULL OR n.checked_at < ?)${operator.length ? ` AND p.payer NOT IN (${operator.map(() => "?").join(",")})` : ""})
     ORDER BY random() LIMIT ?`,
  ).bind(now - NAME_TTL_SECONDS, ...operator, NAMES_PER_RUN).all<{ address: string }>()).results ?? [];
  let named = 0, none = 0, failed = 0;
  for (const { address } of due) {
    const r = await lookupPayerName(e, address);
    if (r.state === "unknown") { failed++; continue; }
    if (r.state === "none") none++;
    await e.DB.prepare("INSERT OR REPLACE INTO payer_names (address, state, name, source, checked_at) VALUES (?, ?, ?, ?, ?)")
      .bind(address, r.state, r.state === "named" ? r.name : null, r.state === "named" ? r.source : null, now).run();
    if (r.state === "named") named++;
  }
  return { named, none, failed };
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
