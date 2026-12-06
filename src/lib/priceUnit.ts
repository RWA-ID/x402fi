/** What one price buys. Shared by pages, cards, the MCP, llms.txt and the discovery feed. */
export type PriceUnit = "call" | "minute";

export const PRICE_UNITS: readonly PriceUnit[] = ["call", "minute"];

export const asUnit = (u: unknown): PriceUnit => (u === "minute" ? "minute" : "call");

/** "per call" / "per minute". */
export const perUnit = (u: unknown): string => `per ${asUnit(u)}`;

/** Short suffix for tight spots: "/ call", "/ min". */
export const slashUnit = (u: unknown): string => (asUnit(u) === "minute" ? "/ min" : "/ call");

/** Price with its unit for plain text: "$0.10/min", "$0.01". A call is the default, so it stays bare. */
export const priceWithUnit = (price: string, u: unknown): string => (asUnit(u) === "minute" ? `${price}/min` : price);
