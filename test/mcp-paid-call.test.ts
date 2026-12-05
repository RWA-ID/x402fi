import { describe, it, expect } from "vitest";
import { verifyTypedData, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildPaymentRequired } from "@/lib/x402/requirements";
import { verifyPayment } from "@/lib/x402/facilitator";
import { decodeHeader, encodeHeader } from "@/lib/x402/encoding";
import type { PaymentPayload } from "@/lib/x402/types";
import { nativePaymentHeader, paymentPayloadFor, prepareCall, prepareNativeCall, refusalHint, SIGNING_WINDOW_SECONDS, typedDataFor } from "@/lib/mcp/paidCall";

const NOW = 1_800_000_000;
const SELLER = "0x1111111111111111111111111111111111111111" as const;
const NONCE = ("0x" + "cd".repeat(32)) as Hex;

const chain = (now = BigInt(NOW)): PublicClient =>
  ({
    getBlock: async () => ({ timestamp: now }),
    verifyTypedData: (a: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(a),
    readContract: async ({ functionName }: { functionName: string }) => (functionName === "authorizationState" ? false : 10_000_000n),
  }) as unknown as PublicClient;

function setup() {
  const account = privateKeyToAccount(generatePrivateKey());
  const pr = buildPaymentRequired({ url: "https://x402fi.dev/g/demo", description: "d", amountAtomic: 20_000n, payTo: SELLER, identityName: "demo.hoodfi.eth" });
  const prepared = prepareCall({ url: "https://x402fi.dev/g/demo?q=1", method: "GET", paymentRequired: pr, payer: account.address.toLowerCase(), nowSeconds: NOW, nonce: NONCE });
  return { account, pr, prepared };
}

/** Signs the typed data exactly as a wallet receives it: the eth_signTypedData_v4 JSON with decimal strings. */
async function walletSign(account: ReturnType<typeof privateKeyToAccount>, td: ReturnType<typeof typedDataFor>) {
  const json = JSON.parse(JSON.stringify(td));
  // viem derives EIP712Domain from `domain` itself, as wallets do; drop the explicit entry.
  const types = Object.fromEntries(Object.entries(json.types).filter(([k]) => k !== "EIP712Domain"));
  return account.signTypedData({ domain: json.domain, types, primaryType: json.primaryType, message: json.message });
}

describe("MCP paid call", () => {
  it("authorizes exactly the 402's amount to its payTo, from the payer, for the signing window", () => {
    const { prepared, account } = setup();
    expect(prepared.authorization).toEqual({
      from: account.address,
      to: SELLER,
      value: "20000",
      validAfter: "0",
      validBefore: String(NOW + SIGNING_WINDOW_SECONDS),
      nonce: NONCE,
    });
  });

  it("a wallet's signature of typed_data passes x402Fi's own payment verification", async () => {
    const { account, prepared } = setup();
    const signature = await walletSign(account, typedDataFor(prepared.authorization));
    const payment = paymentPayloadFor(prepared, signature);
    // Through the header round trip, as the gateway reads it.
    const fromHeader = decodeHeader<PaymentPayload>(encodeHeader(payment));
    expect(await verifyPayment(chain(), fromHeader, prepared.accepted, { minValiditySeconds: 40n })).toEqual({ isValid: true, payer: account.address });
  });

  it("is refused by verification once the signing window has passed", async () => {
    const { account, prepared } = setup();
    const payment = paymentPayloadFor(prepared, await walletSign(account, typedDataFor(prepared.authorization)));
    expect(await verifyPayment(chain(BigInt(NOW + SIGNING_WINDOW_SECONDS)), payment, prepared.accepted)).toMatchObject({ isValid: false, invalidReason: "authorization_expired" });
  });

  it("refuses a prepared call whose amount or payee was changed, and a malformed signature", async () => {
    const { account, prepared } = setup();
    const sig = await walletSign(account, typedDataFor(prepared.authorization));
    expect(() => paymentPayloadFor({ ...prepared, authorization: { ...prepared.authorization, value: "1" } }, sig)).toThrow(/value differs/);
    expect(() => paymentPayloadFor({ ...prepared, accepted: { ...prepared.accepted, payTo: "0x2222222222222222222222222222222222222222" } }, sig)).toThrow(/to differs/);
    expect(() => paymentPayloadFor(prepared, "0x1234")).toThrow(/65-byte/);
  });

  it("a signature over a changed amount fails verification even if prepared is edited consistently", async () => {
    const { account, prepared } = setup();
    const cheap = { ...prepared, accepted: { ...prepared.accepted, amount: "1" }, authorization: { ...prepared.authorization, value: "1" } };
    const payment = paymentPayloadFor(cheap, await walletSign(account, typedDataFor(cheap.authorization)));
    // The gateway verifies against ITS OWN price, not the one the agent sent back.
    expect(await verifyPayment(chain(), payment, prepared.accepted)).toMatchObject({ isValid: false, invalidReason: "invalid_amount" });
  });

  it("refuses to prepare without a usable payer or 402", () => {
    const { pr } = setup();
    expect(() => prepareCall({ url: "u", method: "GET", paymentRequired: pr, payer: "nope", nowSeconds: NOW, nonce: NONCE })).toThrow(/payer/);
    expect(() => prepareCall({ url: "u", method: "GET", paymentRequired: { ...pr, accepts: [] }, payer: SELLER, nowSeconds: NOW, nonce: NONCE })).toThrow(/no way to pay/);
  });

  it("explains refusals in plain language", () => {
    expect(refusalHint("invalid_amount")).toMatch(/price changed/);
    expect(refusalHint("authorization_already_used")).toMatch(/do not resend/);
    expect(refusalHint("something_new")).toMatch(/Nothing was charged/);
  });
});

describe("MCP paid call: native endpoints", () => {
  const USDG_ADDR = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
  // A seller's own v2 option, with a field x402Fi does not know: it must round-trip untouched.
  const v2Accept = { scheme: "exact", network: "eip155:4663", amount: "30000", asset: USDG_ADDR, payTo: SELLER, maxTimeoutSeconds: 300, extra: { name: "Global Dollar", version: "1", sellerTag: "w1" } };
  const v1Accept = { scheme: "exact", network: "robinhood", maxAmountRequired: "20000", resource: "https://seller.example/scan", description: "d", mimeType: "application/json", asset: USDG_ADDR, payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: "Global Dollar", version: "1" } };
  const base = (accepted: Record<string, unknown>, x402Version: 1 | 2, payer: string) =>
    prepareNativeCall({ url: "https://seller.example/jobs", method: "POST", body: "{}", x402Version, accepted, resource: { url: "https://seller.example/jobs" }, listedPayTo: SELLER, payer, nowSeconds: NOW, nonce: NONCE });

  it("pays only the payout wallet the x402Fi listing names", () => {
    const account = privateKeyToAccount(generatePrivateKey());
    expect(() => base({ ...v2Accept, payTo: "0x2222222222222222222222222222222222222222" }, 2, account.address)).toThrow(/listing pays/);
  });

  it("never signs for longer than the seller's own window", () => {
    const account = privateKeyToAccount(generatePrivateKey());
    expect(base(v1Accept, 1, account.address).authorization.validBefore).toBe(String(NOW + 60));
    expect(base(v2Accept, 2, account.address).authorization.validBefore).toBe(String(NOW + 300));
    expect(base({ ...v2Accept, maxTimeoutSeconds: undefined }, 2, account.address).authorization.validBefore).toBe(String(NOW + SIGNING_WINDOW_SECONDS));
  });

  it("v2: sends the seller's option exactly as written, in PAYMENT-SIGNATURE, and the gateway's own verifier accepts the signature", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const prepared = base(v2Accept, 2, account.address);
    const sig = await walletSign(account, typedDataFor(prepared.authorization));
    const h = await nativePaymentHeader(JSON.parse(JSON.stringify(prepared)), sig, SELLER);
    expect(h.name).toBe("PAYMENT-SIGNATURE");
    expect(h.payment).toMatchObject({ x402Version: 2, accepted: v2Accept, resource: { url: "https://seller.example/jobs" } });
    expect((h.payment.payload as { authorization: { value: string } }).authorization.value).toBe("30000");
  });

  it("v1: sends {x402Version:1, scheme, network, payload} in X-PAYMENT", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const prepared = base(v1Accept, 1, account.address);
    const h = await nativePaymentHeader(prepared, await walletSign(account, typedDataFor(prepared.authorization)), SELLER);
    expect(h.name).toBe("X-PAYMENT");
    expect(Object.keys(h.payment).sort()).toEqual(["network", "payload", "scheme", "x402Version"]);
    expect(h.payment).toMatchObject({ x402Version: 1, scheme: "exact", network: "robinhood" });
  });

  it("never sends a payment that is not the payer's own signature of exactly this authorization", async () => {
    const payer = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const prepared = base(v2Accept, 2, payer.address);
    const td = typedDataFor(prepared.authorization);
    await expect(nativePaymentHeader(prepared, await walletSign(other, td), SELLER)).rejects.toThrow(/not the payer's signature/);
    const good = await walletSign(payer, td);
    await expect(nativePaymentHeader({ ...prepared, authorization: { ...prepared.authorization, validBefore: String(NOW + 99_999) } }, good, SELLER)).rejects.toThrow(/not the payer's signature/);
    await expect(nativePaymentHeader({ ...prepared, authorization: { ...prepared.authorization, to: "0x2222222222222222222222222222222222222222" } }, good, SELLER)).rejects.toThrow(/payout wallet/);
    await expect(nativePaymentHeader({ ...prepared, accepted: { ...prepared.accepted, amount: "1" } }, good, SELLER)).rejects.toThrow(/seller's amount/);
    await expect(nativePaymentHeader(prepared, good, "0x3333333333333333333333333333333333333333")).rejects.toThrow(/payout wallet/);
  });
});

describe("usdgAccept", () => {
  it("picks the exact USDG option on Robinhood Chain, as written", async () => {
    const { usdgAccept } = await import("@/lib/x402/native");
    const base = { scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: SELLER, amount: "1" };
    const usdg = { scheme: "exact", network: "eip155:4663", asset: "0x5fc5360d0400a0fd4f2af552add042d716f1d168", payTo: SELLER, amount: "2", extra: { custom: 1 } };
    expect(usdgAccept([base, usdg])).toBe(usdg);
    expect(usdgAccept([base])).toBeUndefined();
    expect(usdgAccept([{ ...usdg, scheme: "upto" }])).toBeUndefined();
  });
});

describe("listings sharing one seller URL (Priors agent002)", () => {
  it("attributes the call to the worker the seller's 402 names, and refuses a wallet none of them use", async () => {
    const { listingForPayTo } = await import("@/lib/mcp/paidCall");
    const w = [{ slug: "w1", payTo: "0x1111111111111111111111111111111111111111" }, { slug: "w2", payTo: "0x2222222222222222222222222222222222222222" }];
    expect(listingForPayTo(w, "0x2222222222222222222222222222222222222222")?.slug).toBe("w2");
    expect(listingForPayTo(w, "0X2222222222222222222222222222222222222222".replace("0X", "0x"))?.slug).toBe("w2");
    // An unknown wallet falls back to the first listing, and prepareNativeCall then refuses it.
    const fallback = listingForPayTo(w, "0x9999999999999999999999999999999999999999")!;
    const account = privateKeyToAccount(generatePrivateKey());
    expect(() => prepareNativeCall({ url: "https://agent002.priors.trade/jobs", method: "POST", x402Version: 2, accepted: { scheme: "exact", amount: "100000", payTo: "0x9999999999999999999999999999999999999999" }, listedPayTo: fallback.payTo, payer: account.address, nowSeconds: NOW, nonce: NONCE })).toThrow(/listing pays/);
    expect(listingForPayTo([], "0x1")).toBeUndefined();
  });
});
