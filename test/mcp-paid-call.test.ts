import { describe, it, expect } from "vitest";
import { verifyTypedData, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildPaymentRequired } from "@/lib/x402/requirements";
import { verifyPayment } from "@/lib/x402/facilitator";
import { decodeHeader, encodeHeader } from "@/lib/x402/encoding";
import type { PaymentPayload } from "@/lib/x402/types";
import { paymentPayloadFor, prepareCall, refusalHint, SIGNING_WINDOW_SECONDS, typedDataFor } from "@/lib/mcp/paidCall";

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
