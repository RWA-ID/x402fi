#!/usr/bin/env node
// Pays one x402Fi endpoint THROUGH THE MCP, as an agent would: call_service, sign the
// returned typed_data with a local wallet, complete_call. Prints each step.
// Run it yourself:   node scripts/mcp-pay-demo.mjs [url] [envFile] [envVar]
// Defaults: the $0.01 demo, ~/hoodfi-eth/contracts/.env, PRIVATE_KEY.
// The key is read at run time and never printed. Refuses anything above $0.01
// (raise per run with MAX_USDG=0.05). MCP=http://localhost:8787/mcp to test a local build.
// POST endpoints: METHOD=POST BODY='{"chain":"robinhood"}'. A seller's own (native) URL works too.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createPublicClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const MCP = process.env.MCP ?? "https://x402fi.dev/mcp";
const MAX_USDG = process.env.MAX_USDG ?? "0.01";
const url = process.argv[2] ?? "https://x402fi.dev/g/demo-quote?symbol=USDG";
const envFile = process.argv[3] ?? `${homedir()}/hoodfi-eth/contracts/.env`;
const envVar = process.argv[4] ?? "PRIVATE_KEY";
const method = (process.env.METHOD ?? "GET").toUpperCase();
const body = process.env.BODY;

const m = readFileSync(envFile, "utf8").match(new RegExp(`^${envVar}=["']?(0x)?([0-9a-fA-F]{64})["']?\\s*$`, "m"));
if (!m) { console.error(`No ${envVar} in ${envFile}`); process.exit(1); }
const account = privateKeyToAccount(`0x${m[2]}`);

const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const rh = createPublicClient({ transport: http("https://rpc.mainnet.chain.robinhood.com") });
const balance = () => rh.readContract({ address: USDG, abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [account.address] });

let id = 0;
async function tool(name, args) {
  const res = await fetch(MCP, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${name}: ${JSON.stringify(j.error)}`);
  const r = j.result;
  if (r.isError) { console.error(`\n${name} refused: ${r.content?.[0]?.text}`); process.exit(2); }
  return r.structuredContent;
}

console.log(`MCP          ${MCP}`);
console.log(`payer        ${account.address}`);
const before = await balance();
console.log(`USDG before  ${Number(before) / 1e6}`);
console.log(`budget       ${MAX_USDG} USDG\n`);

console.log("1. call_service");
const quote = await tool("call_service", { url, method, ...(body !== undefined ? { body } : {}), payer: account.address, max_price_usd: MAX_USDG });
if (quote.paid === false) {
  console.log(`   free endpoint, HTTP ${quote.status}:`, JSON.stringify(quote.seller_response).slice(0, 500));
  process.exit(0);
}
console.log(`   price ${quote.price_usd} USDG to ${quote.pay_to}${quote.payee_name ? ` (${quote.payee_name})` : ""}, signature valid until ${quote.expires_at}`);
if (quote.paid_directly_to_seller) console.log(`   paid directly to the seller (listing ${quote.listing}, x402 v${quote.x402_version}): the seller settles it, not x402Fi`);

console.log("2. sign typed_data locally (EIP-712)");
const td = quote.typed_data;
const types = Object.fromEntries(Object.entries(td.types).filter(([k]) => k !== "EIP712Domain"));
const signature = await account.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });

console.log("3. complete_call");
const done = await tool("complete_call", { prepared: quote.prepared, signature });
console.log(`   paid ${done.price_usd} USDG, HTTP ${done.status}${done.charged ? `, charged on chain: ${done.charged}` : ""}`);
console.log(`   transaction  ${done.explorer ?? "(the seller sent no settlement header)"}`);
console.log(`   receipt      ${done.receipt ?? "(none: settled by the seller)"}`);
console.log(`   response     ${JSON.stringify(done.seller_response).slice(0, 500)}`);
// A node can answer from just before the settlement block: wait up to ~10 s for the new balance.
let after = await balance();
for (let i = 0; i < 10 && after === before; i++) { await new Promise((r) => setTimeout(r, 1000)); after = await balance(); }
console.log(`\nUSDG after   ${Number(after) / 1e6}${after === before ? "  (the RPC has not caught up yet: check the transaction link)" : ""}`);
