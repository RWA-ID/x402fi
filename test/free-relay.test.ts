import { describe, it, expect } from "vitest";
import { relayFreeResponse } from "@/lib/gateway/freeRelay";

// 2026-12-08: probe listings used free endpoints to make x402fi.dev answer
// 301 Location: http://127.0.0.1:8080/… and metadata.google.internal/….
describe("free endpoint relay", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} and never relays its Location`, async () => {
      const up = new Response(null, { status, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      const r = await relayFreeResponse(up, "GET");
      expect(r.status).toBe(502);
      expect(r.headers.get("location")).toBeNull();
      expect(await r.json()).toMatchObject({ upstreamStatus: status });
    });
  }

  it("relays a 200 with its body and safe headers", async () => {
    const up = new Response("hello", { status: 200, headers: { "content-type": "text/plain", "set-cookie": "a=b", "x-seller": "1" } });
    const r = await relayFreeResponse(up, "GET");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("hello");
    expect(r.headers.get("x-seller")).toBe("1");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("still relays a seller's 4xx as is", async () => {
    const r = await relayFreeResponse(new Response("nope", { status: 404 }), "GET");
    expect(r.status).toBe(404);
  });

  it("sends no body on HEAD", async () => {
    const r = await relayFreeResponse(new Response("x", { status: 200 }), "HEAD");
    expect(await r.text()).toBe("");
  });
});
