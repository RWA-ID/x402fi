import { describe, expect, it } from "vitest";
import { readTimeout, relayRpc, rpcBatchCall } from "@/lib/rpcRelay";

/** A fetch that answers from a script, one entry per call, and records the URLs asked. */
function script(answers: Array<Response | Error>) {
  const asked: string[] = [];
  const fetcher = (async (url: string) => {
    asked.push(url);
    const a = answers.shift()!;
    if (a instanceof Error) throw a;
    return a;
  }) as unknown as typeof fetch;
  return { asked, fetcher };
}
const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
const status = (s: number) => new Response("{}", { status: s });

describe("relayRpc", () => {
  it("moves a read past a spent key, a timeout and a 5xx", async () => {
    const { asked, fetcher } = script([status(429), new Error("timeout"), status(525), ok("0x1")]);
    const r = await relayRpc(["a", "b", "c", "d"], "{}", false, fetcher);
    expect(r.status).toBe(200);
    expect(asked).toEqual(["a", "b", "c", "d"]);
  });
  it("resends a transaction only after a refusal, never after a 5xx or a timeout", async () => {
    const refused = script([status(429), ok("0xhash")]);
    expect((await relayRpc(["a", "b"], "{}", true, refused.fetcher)).status).toBe(200);
    const unsure = script([status(502), ok("0xhash")]);
    expect((await relayRpc(["a", "b"], "{}", true, unsure.fetcher)).status).toBe(502);
    expect(unsure.asked).toEqual(["a"]);
    const timedOut = script([new Error("timeout"), ok("0xhash")]);
    expect((await relayRpc(["a", "b"], "{}", true, timedOut.fetcher)).status).toBe(502);
    expect(timedOut.asked).toEqual(["a"]);
  });
  it("leaves a stalled read quickly, and gives the last RPC longer", async () => {
    expect([0, 1, 2].map((i) => readTimeout(i, 3))).toEqual([1_500, 1_500, 8_000]);
    const stalls = ((url: string, init: RequestInit) =>
      url === "b" ? Promise.resolve(ok("0x1")) : new Promise((_, no) => init.signal!.addEventListener("abort", () => no(new Error("timeout"))))) as unknown as typeof fetch;
    const t = Date.now();
    expect((await relayRpc(["a", "b"], "{}", false, stalls)).status).toBe(200);
    expect(Date.now() - t).toBeLessThan(3_000);
  });
  it("returns the last answer when every RPC refuses", async () => {
    expect((await relayRpc(["a", "b"], "{}", false, script([status(429), status(403)]).fetcher)).status).toBe(403);
  });
});

describe("rpcBatchCall", () => {
  const limited = () => Response.json([0, 1].map((id) => ({ id, error: { code: 429, message: "Request rate limit exceeded" } })));
  it("waits out a rate limit reported inside a 200, and keeps request order", async () => {
    const { asked, fetcher } = script([limited(), status(429), Response.json([{ id: 1, result: "b" }, { id: 0, result: "a" }])]);
    expect(await rpcBatchCall("u", "m", [[], []], fetcher, 1)).toEqual(["a", "b"]);
    expect(asked).toHaveLength(3);
  });
  it("gives up after three waits, and never retries another error", async () => {
    await expect(rpcBatchCall("u", "m", [[], []], script([limited(), limited(), limited(), limited()]).fetcher, 1)).rejects.toThrow(/rate limited/);
    const bad = script([Response.json([{ id: 0, error: { code: -32000, message: "boom" } }])]);
    await expect(rpcBatchCall("u", "m", [[]], bad.fetcher, 1)).rejects.toThrow("boom");
    expect(bad.asked).toHaveLength(1);
  });
});
