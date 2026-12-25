import "server-only";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@/db/schema";

export interface AppEnv {
  DB: D1Database;
  KV: KVNamespace;
  /** Secret: settlement hot wallet. Holds ETH on 4663 for gas only. */
  SETTLEMENT_PRIVATE_KEY?: string;
  /** Secret: HMAC key for session cookies. */
  SESSION_SECRET?: string;
  /** Secret: keyed Robinhood Chain RPC, preferred over the public one. */
  ROBINHOOD_RPC_URL?: string;
  /** Secret: Ethereum mainnet RPC (server-only key) for ENS reads and sign-in; public RPCs back it up. */
  MAINNET_RPC_URL?: string;
  /** Var: listing text scan mode, "off" (default) | "flag" | "block". See lib/textscan. */
  LISTING_TEXT_SCAN?: string;
  /** Var: paid-response check mode, "off" (default) | "flag" | "block". See lib/delivery. */
  DELIVERY_SCAN?: string;
  /** Var: settlements the public facilitator pays for per payee and UTC day. Default 200. See lib/x402/settleBudget. */
  FACILITATOR_DAILY_SETTLES?: string;
  /** Var: settlements the gateway pays for per payee and UTC day. Default 1000. See lib/x402/settleBudget. */
  GATEWAY_DAILY_SETTLES?: string;
  /** Secret, optional: Robinhood Chain RPC the payer indexer reads logs from first (e.g. a free-tier key). See lib/server/chainIndex. */
  INDEXER_RPC_URL?: string;
  /** Secret: wallets that never count as real payers (the operator's own, across all their seller wallets), comma-separated. A secret, not a var: the repo is public and the list links wallets together. */
  OPERATOR_WALLETS?: string;
  /** Var: HEY Research Lab's published review-signing address(es), comma-separated. Unset = signed reviews refused. See lib/reviews. */
  HEY_REVIEW_SIGNERS?: string;
  /** Secret: bearer token HEY uses to read open review requests (GET /api/reviews/requests). */
  HEY_REVIEW_FEED_TOKEN?: string;
}

/** Read bindings via OpenNext. Never `process.env` on Workers for bindings. */
export function env(): AppEnv {
  return getCloudflareContext().env as unknown as AppEnv;
}

export async function envAsync(): Promise<AppEnv> {
  return (await getCloudflareContext({ async: true })).env as unknown as AppEnv;
}

export function db(e: AppEnv = env()) {
  return drizzle(e.DB, { schema });
}
