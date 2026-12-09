/** Request/response headers the gateway never passes through. */
export const HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
  "host", "cookie", "authorization", "content-length", "cf-connecting-ip", "x-forwarded-for", "x-real-ip",
  "payment-signature", "x-payment",
]);

/**
 * Relays a free endpoint's answer to the caller. A redirect is refused, never
 * relayed: passing the seller's Location on would turn x402fi.dev into an open
 * redirect (seen 2026-12-08: listings bouncing callers to 127.0.0.1 and cloud
 * metadata hosts through URL shorteners). The paid path already refuses non-2xx.
 */
export async function relayFreeResponse(up: Response, method: string): Promise<Response> {
  if (up.status >= 300 && up.status < 400) {
    await up.body?.cancel();
    return new Response(
      JSON.stringify({ error: "The service answered with a redirect, which the gateway does not relay.", upstreamStatus: up.status }, null, 2),
      { status: 502, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } },
    );
  }
  const out = new Headers();
  up.headers.forEach((val, key) => {
    const k = key.toLowerCase();
    if (!HOP.has(k) && k !== "set-cookie" && k !== "content-encoding") out.set(key, val);
  });
  out.set("access-control-allow-origin", "*");
  return new Response(method === "HEAD" ? null : await up.arrayBuffer(), { status: up.status, headers: out });
}
