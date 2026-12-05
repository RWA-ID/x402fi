import "server-only";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/ssrf";
import { HEADERS } from "@/lib/x402/encoding";
import { parseNative402, readNative402, usdgAccept, type NativeProbe } from "@/lib/x402/native";
import { envAsync } from "./env";

const TTL = 600;

/** The seller's direct URL for a native endpoint: listing base + endpoint path + example. */
export function nativeUrl(upstreamUrl: string, path: string, example?: string | null): string {
  const u = new URL(upstreamUrl);
  const base = u.pathname.replace(/\/$/, "");
  const p = path === "/" ? "" : path;
  const ex = (example ?? "").trim();
  const [exPath, exQuery] = ex.startsWith("?") ? ["", ex.slice(1)] : ex.split("?");
  u.pathname = (base + p + (exPath && exPath.startsWith("/") ? exPath : "")) || "/";
  if (exQuery) new URLSearchParams(exQuery).forEach((v, k) => u.searchParams.append(k, v));
  return u.toString();
}

/**
 * Calls a seller's own x402 endpoint once, unpaid, and reads its 402. Cached (failures
 * briefly, so a seller fixing their endpoint shows up fast). Never sends a payment.
 */
export async function probeNative(url: string, method: string, body: string | null, opts: { fresh?: boolean } = {}): Promise<NativeProbe> {
  const e = await envAsync();
  const key = `native:${method}:${url}:${body ?? ""}`;
  if (!opts.fresh) {
    const hit = await e.KV.get(key, "json").catch(() => null);
    if (hit) return hit as NativeProbe;
  }
  let result: NativeProbe;
  try {
    await assertSafeUrl(url);
    const r = await fetch(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "x402Fi-listing-probe/1 (+https://x402fi.dev)" },
      body: method === "GET" || method === "HEAD" ? undefined : body ?? "{}",
    });
    const text = (await r.text()).slice(0, 100_000);
    result = parseNative402(r.status, r.headers.get(HEADERS.required), text);
  } catch (err) {
    result = { ok: false, reason: err instanceof UnsafeUrlError ? err.message : (err as Error).name === "TimeoutError" ? "the endpoint did not answer within 8 seconds" : "could not reach the endpoint" };
  }
  await e.KV.put(key, JSON.stringify(result), { expirationTtl: result.ok ? TTL : 60 }).catch(() => {});
  return result;
}

export type NativeOffer =
  | { ok: true; x402Version: 1 | 2; accepted: Record<string, unknown>; resource?: unknown; payeeName: string | null }
  | { ok: false; reason: string };

/**
 * The seller's 402 for this exact request, fetched fresh (never cached: it is about to be
 * paid) and its USDG option kept exactly as written, for the MCP's paid call.
 */
export async function fetchNativeOffer(url: string, method: string, body: string | null): Promise<NativeOffer> {
  try {
    await assertSafeUrl(url);
    const r = await fetch(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "x402Fi-mcp/0.3 (+https://x402fi.dev)" },
      body: method === "GET" || method === "HEAD" ? undefined : body ?? "{}",
    });
    const text = (await r.text()).slice(0, 100_000);
    const header = r.headers.get(HEADERS.required);
    const checked = parseNative402(r.status, header, text);
    if (!checked.ok) return checked;
    const pr = readNative402(header, text);
    const accepted = pr?.accepts ? usdgAccept(pr.accepts) : undefined;
    if (!pr || !accepted) return { ok: false, reason: "no `exact` USDG payment on Robinhood Chain in the 402" };
    if (JSON.stringify(accepted).length > 8_000) return { ok: false, reason: "the seller's payment option is too large to relay" };
    return { ok: true, x402Version: checked.quote.x402Version, accepted: accepted as Record<string, unknown>, resource: pr.resource, payeeName: checked.quote.payeeName };
  } catch (err) {
    return { ok: false, reason: err instanceof UnsafeUrlError ? err.message : (err as Error).name === "TimeoutError" ? "the endpoint did not answer within 8 seconds" : "could not reach the endpoint" };
  }
}

/** Sends the paid request to the seller's own URL. Same SSRF guard; no redirects followed (a payment header must not travel). */
export async function sendNativePaid(url: string, method: string, body: string | undefined, header: { name: string; value: string }): Promise<Response> {
  await assertSafeUrl(url);
  return fetch(url, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
    headers: { accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}), "user-agent": "x402Fi-mcp/0.3 (+https://x402fi.dev)", [header.name]: header.value },
    body,
  });
}
