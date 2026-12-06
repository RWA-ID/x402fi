import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/server/session", () => ({ currentSeller: async () => null }));
vi.mock("@/lib/server/env", () => ({ db: () => ({}), envAsync: async () => ({}) }));

const { validateService } = await import("@/lib/server/services");

const base = { name: "Pin", method: "POST", path: "/pin", pricing: "fixed" as const, price: "0.01" };

describe("validateService: example response", () => {
  it("accepts valid JSON and plain text", () => {
    expect(validateService({ ...base, exampleResponse: '{"cid":"bafy"}' }).ok).toBe(true);
    expect(validateService({ ...base, exampleResponse: "OK, pinned." }).ok).toBe(true);
  });
  it("rejects text that looks like JSON but does not parse (the double-escaped case)", () => {
    const r = validateService({ ...base, exampleResponse: '{\\n  "registered": true\\n}' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.exampleResponse).toMatch(/does not parse/);
  });
  it("clears it with an empty string", () => {
    const r = validateService({ ...base, exampleResponse: "  " });
    expect(r.ok && r.value.exampleResponse).toBeNull();
  });
});

describe("validateService: free and example requests", () => {
  it("a free endpoint needs no price", () => {
    expect(validateService({ name: "Status", method: "GET", path: "/status", pricing: "free", price: null }).ok).toBe(true);
  });
  it("a fixed endpoint still needs one", () => {
    expect(validateService({ name: "Pin", method: "POST", path: "/pin", pricing: "fixed", price: null }).ok).toBe(false);
  });
  it("stores a bare k=v example as a query", () => {
    const r = validateService({ ...base, exampleRequest: "token=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" });
    expect(r.ok && r.value.exampleRequest).toBe("?token=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
  });
  it("leaves paths and ?queries alone", () => {
    for (const ex of ["?symbol=AAPL", "/register/yourname", "/owner/0xabc/names?x=1"]) {
      const r = validateService({ ...base, exampleRequest: ex });
      expect(r.ok && r.value.exampleRequest).toBe(ex);
    }
  });
});

describe("validateService: accepts a file", () => {
  it("stores the flag on a POST endpoint", () => {
    const v = validateService({ ...base, acceptsFile: true });
    expect(v.ok && v.value.acceptsFile).toBe(true);
  });

  it("refuses the flag on a GET endpoint", () => {
    const v = validateService({ ...base, method: "GET", acceptsFile: true });
    expect(!v.ok && v.errors.acceptsFile).toMatch(/Only a POST/);
  });

  it("clears the flag when an edit switches the endpoint to GET", () => {
    const v = validateService({ method: "GET" }, { name: "Pin", method: "POST", pricing: "fixed", priceAtomic: "10000", acceptsFile: true });
    expect(v.ok && v.value.acceptsFile).toBe(false);
  });
});

describe("validateService: price unit", () => {
  const native = { name: "Hire", method: "POST", path: "/jobs", pricing: "native" as const };
  it("a native endpoint can charge per minute", () => {
    const v = validateService({ ...native, priceUnit: "minute" });
    expect(v.ok && v.value.priceUnit).toBe("minute");
  });
  it("refuses per minute on an endpoint x402Fi charges for (the gateway charges per call)", () => {
    const v = validateService({ ...base, priceUnit: "minute" });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors.priceUnit).toMatch(/per call/);
  });
  it("refuses an unknown unit", () => {
    expect(validateService({ ...native, priceUnit: "hour" as never }).ok).toBe(false);
  });
  it("switching a per-minute endpoint off native resets it to per call", () => {
    const v = validateService({ pricing: "fixed", price: "0.10" }, { name: "Hire", method: "POST", pricing: "native", priceUnit: "minute" });
    expect(v.ok && v.value.priceUnit).toBe("call");
  });
});
