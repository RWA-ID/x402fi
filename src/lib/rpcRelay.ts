/** Public Ethereum mainnet RPCs behind MAINNET_RPC_URL. Checked with a real eth_call 2026-12-25; eth.llamarpc.com is dead. */
export const PUBLIC_MAINNET_RPCS = ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"];

/**
 * How long a read waits on RPC number `i` of `count`. Short while another is left to ask:
 * from Workers, PublicNode stalled 3-8 s on about 1 call in 3 (2026-12-25) and otherwise
 * answered in under 0.3 s.
 */
export const readTimeout = (i: number, count: number) => (i < count - 1 ? 1_500 : 8_000);

/** Statuses that mean the RPC refused the request before acting on it: bad key, spent quota, rate limit. */
const REFUSED = new Set([401, 402, 403, 429]);

/**
 * Forwards a JSON-RPC body to the first RPC that answers. The last RPC's answer is returned
 * whatever it is. A body that sends a transaction moves on only after a plain refusal: after a
 * timeout or a 5xx the node may already have it, and a second node would answer "already known".
 */
export async function relayRpc(urls: string[], body: string, sends: boolean, fetcher: typeof fetch = fetch): Promise<Response> {
  let last: Response | null = null;
  for (const [i, url] of urls.entries()) {
    try {
      last = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(sends ? 20_000 : readTimeout(i, urls.length)) });
    } catch {
      last = null;
      if (sends) break;
      continue;
    }
    if (last.ok || (sends && !REFUSED.has(last.status))) break;
  }
  if (!last) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "RPC unavailable, try again" } }, { status: 502 });
  return new Response(last.body, { status: last.status, headers: { "content-type": "application/json" } });
}

export class RateLimited extends Error {}

/** One JSON-RPC batch, results in request order. Throws if any call failed or is missing; RateLimited if that was why. */
async function batchOnce(url: string, method: string, paramsList: unknown[][], fetcher: typeof fetch): Promise<unknown[]> {
  const body = paramsList.map((params, id) => ({ jsonrpc: "2.0", id, method, params }));
  const res = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  if (res.status === 429) throw new RateLimited(`batch ${method}: HTTP 429`);
  if (!res.ok) throw new Error(`batch ${method}: HTTP ${res.status}`);
  const out = (await res.json()) as Array<{ id: number; result?: unknown; error?: { code?: number; message?: string } }>;
  if (!Array.isArray(out)) throw new Error(`batch ${method}: not a batch answer`);
  // Blockhash counts every call in a batch and answers 200 with a 429 error in each entry.
  if (out.some((r) => r.error?.code === 429)) throw new RateLimited(`batch ${method}: rate limited`);
  const byId = new Map(out.map((r) => [r.id, r]));
  return paramsList.map((_, id) => {
    const r = byId.get(id);
    if (!r || r.error || r.result === undefined) throw new Error(`batch ${method}: ${r?.error?.message ?? "missing answer"}`);
    return r.result;
  });
}

/** batchOnce, waiting out a per-second rate limit up to three times. */
export async function rpcBatchCall(url: string, method: string, paramsList: unknown[][], fetcher: typeof fetch = fetch, waitMs = 1_200): Promise<unknown[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await batchOnce(url, method, paramsList, fetcher);
    } catch (err) {
      if (!(err instanceof RateLimited) || attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, waitMs * (attempt + 1)));
    }
  }
}
