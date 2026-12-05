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
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { ROBINHOOD_CHAIN_ID, USDG } from "@/lib/chains";
import { transferWithAuthorizationTypes } from "@/lib/x402/eip712";
import type { Authorization, PaymentPayload, PaymentRequired, PaymentRequirements } from "@/lib/x402/types";

/** How long the buyer has to sign and send: room for a wallet app's approval step. */
export const SIGNING_WINDOW_SECONDS = 900;

export interface PreparedCall {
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
