/**
 * The MCP's paid call, in two steps, without x402Fi ever holding a key:
 *  1. call_service prices the request and returns an EIP-3009 authorization as EIP-712 typed
 *     data for the BUYER's wallet to sign (PayBox, MetaMask, a CDP wallet...), plus a
 *     `prepared` object that carries everything else.
 *  2. complete_call turns `prepared` + the signature into an x402 v2 PaymentPayload and sends
 *     the request through the gateway, which verifies all of it again and settles only after
 *     the seller answers 2xx. A tampered `prepared` therefore fails at the gateway; nothing
 *     here is trusted for money.
 * Pure: no I/O, so every rule is unit-tested.
 */
import { getAddress, isAddress, isAddressEqual, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { ROBINHOOD_CHAIN_ID, USDG } from "@/lib/chains";
import { transferWithAuthorizationTypes, usdgDomain } from "@/lib/x402/eip712";
import { HEADERS } from "@/lib/x402/encoding";
import type { Authorization, PaymentPayload, PaymentRequired, PaymentRequirements } from "@/lib/x402/types";

/** How long the buyer has to sign and send: room for a wallet app's approval step. */
export const SIGNING_WINDOW_SECONDS = 900;

export interface PreparedCall {
  /** Absent on calls prepared by MCP 0.2.0: those are gateway calls. */
  kind?: "gateway";
  url: string;
  method: string;
  body?: string;
  accepted: PaymentRequirements;
  resource?: PaymentRequired["resource"];
  authorization: Authorization;
}

/** EIP-712 typed data in the eth_signTypedData_v4 shape (numbers as decimal strings), which every wallet takes. */
export function typedDataFor(auth: Authorization) {
  return {
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      ...transferWithAuthorizationTypes,
    },
    primaryType: "TransferWithAuthorization" as const,
    domain: { name: USDG.eip712.name, version: USDG.eip712.version, chainId: ROBINHOOD_CHAIN_ID, verifyingContract: getAddress(USDG.address) },
    message: { ...auth },
  };
}

/** The authorization for one 402: exactly its amount, to exactly its payTo, valid from now for the signing window. */
export function prepareCall(opts: {
  url: string;
  method: string;
  body?: string;
  paymentRequired: PaymentRequired;
  payer: string;
  nowSeconds: number;
  nonce: Hex;
}): PreparedCall {
  const accepted = opts.paymentRequired.accepts[0];
  if (!accepted) throw new Error("The 402 offers no way to pay.");
  if (!isAddress(opts.payer)) throw new Error("payer is not an address.");
  if (!/^0x[0-9a-fA-F]{64}$/.test(opts.nonce)) throw new Error("nonce must be 32 bytes.");
  return {
    url: opts.url,
    method: opts.method,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    accepted,
    resource: opts.paymentRequired.resource,
    authorization: {
      from: getAddress(opts.payer),
      to: getAddress(accepted.payTo),
      value: accepted.amount,
      validAfter: "0",
      validBefore: String(opts.nowSeconds + SIGNING_WINDOW_SECONDS),
      nonce: opts.nonce,
    },
  };
}

/**
 * The PAYMENT-SIGNATURE payload. Refuses an obviously inconsistent `prepared` (the gateway
 * would refuse it anyway) so the agent gets a clear message instead of a bare 402.
 */
export function paymentPayloadFor(prepared: PreparedCall, signature: string): PaymentPayload {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error("signature must be a 65-byte hex string (0x + 130 hex). x402Fi accepts plain wallet (EOA) signatures only.");
  }
  const a = prepared.authorization;
  if (!isAddress(a.from) || !isAddress(a.to)) throw new Error("prepared.authorization has an invalid address.");
  if (getAddress(a.to) !== getAddress(prepared.accepted.payTo)) throw new Error("prepared was changed: authorization.to differs from accepted.payTo. Call call_service again.");
  if (a.value !== prepared.accepted.amount) throw new Error("prepared was changed: authorization.value differs from accepted.amount. Call call_service again.");
  return {
    x402Version: 2,
    ...(prepared.resource ? { resource: prepared.resource } : {}),
    accepted: prepared.accepted,
    payload: { signature: signature as Hex, authorization: { ...a, from: getAddress(a.from) as Address, to: getAddress(a.to) as Address } },
  };
}

/** Plain-language next step for a gateway refusal reason. */
export function refusalHint(reason: string | undefined): string {
  switch (reason) {
    case "invalid_amount":
      return "The price changed since call_service (quoted endpoints are priced per request). Call call_service again and sign the new amount.";
    case "authorization_expired":
      return "The signature expired. Call call_service again for a fresh authorization.";
    case "authorization_already_used":
      return "This authorization was already used. Call call_service again for a new one; do not resend the same signature.";
    case "insufficient_funds":
    case "insufficient_funds_in_flight":
      return "The payer's wallet does not hold enough USDG on Robinhood Chain for this call.";
    case "invalid_signature":
      return "The signature does not match the payer and the typed data. Sign typed_data exactly as returned, with the payer's wallet.";
    case "eoa_signature_required":
      return "x402Fi accepts plain wallet (EOA) signatures only, not smart-account signatures.";
    case "self_transfer":
      return "The payer is the service's own payout wallet; pay from another wallet.";
    default:
      return "Nothing was charged. Call call_service again to retry.";
  }
}

/**
 * A native endpoint: the seller's own x402 URL, paid directly to the seller, who settles it.
 * `accepted` is the seller's USDG option EXACTLY as its 402 wrote it (v2 servers compare it
 * field by field), so it round-trips through the agent untouched.
 */
export interface NativePreparedCall {
  kind: "native";
  x402Version: 1 | 2;
  url: string;
  method: string;
  body?: string;
  accepted: Record<string, unknown>;
  resource?: unknown;
  authorization: Authorization;
}

const nativeAmount = (a: Record<string, unknown>) => String(a.amount ?? a.maxAmountRequired ?? "");

export function prepareNativeCall(opts: {
  url: string;
  method: string;
  body?: string;
  x402Version: 1 | 2;
  accepted: Record<string, unknown>;
  resource?: unknown;
  /** The payout wallet on the x402Fi listing: the seller's 402 must ask to be paid exactly there. */
  listedPayTo: string;
  payer: string;
  nowSeconds: number;
  nonce: Hex;
}): NativePreparedCall {
  const amount = nativeAmount(opts.accepted);
  if (!/^\d{1,30}$/.test(amount) || BigInt(amount) <= 0n) throw new Error("The seller's 402 has no usable USDG amount.");
  const payTo = String(opts.accepted.payTo ?? "");
  if (!isAddress(payTo)) throw new Error("The seller's 402 has no valid payTo.");
  if (!isAddress(opts.listedPayTo) || !isAddressEqual(payTo, opts.listedPayTo)) {
    throw new Error(`The seller's endpoint asks to be paid to ${payTo}, but its x402Fi listing pays ${opts.listedPayTo}. Not paying an address the listing does not name.`);
  }
  if (!isAddress(opts.payer)) throw new Error("payer is not an address.");
  if (!/^0x[0-9a-fA-F]{64}$/.test(opts.nonce)) throw new Error("nonce must be 32 bytes.");
  // Never longer than the seller's own window: a server may refuse an authorization that outlives it.
  const t = Number(opts.accepted.maxTimeoutSeconds);
  const window = Number.isInteger(t) && t > 0 ? Math.min(SIGNING_WINDOW_SECONDS, t) : SIGNING_WINDOW_SECONDS;
  return {
    kind: "native",
    x402Version: opts.x402Version,
    url: opts.url,
    method: opts.method,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    accepted: opts.accepted,
    ...(opts.x402Version === 2 && opts.resource !== undefined ? { resource: opts.resource } : {}),
    authorization: {
      from: getAddress(opts.payer),
      to: getAddress(payTo),
      value: amount,
      validAfter: "0",
      validBefore: String(opts.nowSeconds + window),
      nonce: opts.nonce,
    },
  };
}

/**
 * The header for a native call, in the seller's own x402 version: v1 sends
 * `{x402Version:1, scheme, network, payload}` in X-PAYMENT, v2 the PaymentPayload in
 * PAYMENT-SIGNATURE. Checks first, offline, that the signature is the payer's own over
 * exactly this authorization, to exactly the listed payee and amount: a payment is never
 * sent to a seller on the strength of what the agent passed back.
 */
export async function nativePaymentHeader(prepared: NativePreparedCall, signature: string, listedPayTo: string): Promise<{ name: string; payment: Record<string, unknown> }> {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error("signature must be a 65-byte hex string (0x + 130 hex). Plain wallet (EOA) signatures only.");
  }
  const a = prepared.authorization;
  if (!isAddress(a.from) || !isAddress(a.to)) throw new Error("prepared.authorization has an invalid address.");
  if (!isAddress(listedPayTo) || !isAddressEqual(a.to, listedPayTo)) throw new Error("prepared was changed: it no longer pays the listing's payout wallet. Call call_service again.");
  if (!isAddressEqual(a.to, String(prepared.accepted.payTo ?? "0x0000000000000000000000000000000000000000") as Address)) throw new Error("prepared was changed: authorization.to differs from accepted.payTo. Call call_service again.");
  if (a.value !== nativeAmount(prepared.accepted)) throw new Error("prepared was changed: authorization.value differs from the seller's amount. Call call_service again.");
  const signer = await recoverTypedDataAddress({
    domain: usdgDomain,
    types: transferWithAuthorizationTypes,
    primaryType: "TransferWithAuthorization",
    message: { from: getAddress(a.from), to: getAddress(a.to), value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
    signature: signature as Hex,
  }).catch(() => null);
  if (!signer || !isAddressEqual(signer, a.from)) throw new Error("The signature is not the payer's signature of typed_data. Sign typed_data exactly as returned, with the payer's wallet.");
  const payload = { signature, authorization: { ...a, from: getAddress(a.from), to: getAddress(a.to) } };
  if (prepared.x402Version === 1) {
    return { name: HEADERS.payment[1], payment: { x402Version: 1, scheme: prepared.accepted.scheme, network: prepared.accepted.network, payload } };
  }
  return { name: HEADERS.payment[0], payment: { x402Version: 2, ...(prepared.resource !== undefined ? { resource: prepared.resource } : {}), accepted: prepared.accepted, payload } };
}

/**
 * Of the listings that share a seller URL, the one paid to `payTo`; else the first, so the
 * refusal that follows names the wallet the listing expects. Undefined only for no listings.
 */
export function listingForPayTo<T extends { payTo: string }>(listings: T[], payTo: unknown): T | undefined {
  return listings.find((l) => typeof payTo === "string" && l.payTo.toLowerCase() === payTo.toLowerCase()) ?? listings[0];
}
