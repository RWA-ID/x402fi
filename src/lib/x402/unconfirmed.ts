import type { Hex, PublicClient } from "viem";

/**
 * The outcome of a settlement that timed out waiting for its receipt: "settled" or
 * "reverted" once it is mined, null while it is not (still pending, dropped, or the
 * chain could not be read). Null never means "not charged": only a mined revert does.
 */
export async function resolveUnconfirmed(client: Pick<PublicClient, "getTransactionReceipt">, hash: Hex): Promise<"settled" | "reverted" | null> {
  try {
    const receipt = await client.getTransactionReceipt({ hash });
    return receipt.status === "success" ? "settled" : "reverted";
  } catch {
    return null;
  }
}
