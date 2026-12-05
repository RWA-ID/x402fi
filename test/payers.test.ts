import { describe, it, expect } from "vitest";
import {
  aggregatePayers,
  AUTHORIZATION_USED_TOPIC,
  INDEX_START_BLOCK,
  isPartnerRegistryName,
  matchX402Transfers,
  nextScan,
  payerSortKey,
  TRANSFER_TOPIC,
  type RawLog,
} from "@/lib/payers";

const addr = (c: string) => "0x" + c.repeat(40);
const topic = (a: string) => "0x" + "0".repeat(24) + a.slice(2);
const BUYER = addr("b");
const SELLER = addr("5");
const PAYOUT = addr("a");
const REGISTRAR = addr("c");
const SAFE = addr("d");

const transfer = (tx: string, i: number, from: string, to: string, value = 10_000n): RawLog => ({
  transactionHash: tx, logIndex: `0x${i.toString(16)}`, blockNumber: "0x10", topics: [TRANSFER_TOPIC, topic(from), topic(to)], data: `0x${value.toString(16)}`,
});
const authUsed = (tx: string, who: string): RawLog => ({
  transactionHash: tx, logIndex: "0x0", blockNumber: "0x10", topics: [AUTHORIZATION_USED_TOPIC, topic(who), "0x" + "1".repeat(64)], data: "0x",
});

describe("matchX402Transfers", () => {
  it("keeps a Transfer whose sender used an authorization in the same transaction", () => {
    const out = matchX402Transfers([transfer("0xT1", 1, BUYER, PAYOUT)], [authUsed("0xt1", BUYER)]);
    expect(out).toEqual([{ txHash: "0xt1", logIndex: 1, blockNumber: 16, payer: BUYER, payTo: PAYOUT, amountAtomic: "10000" }]);
  });
  it("drops plain transfers: no authorization, or one used by somebody else", () => {
    expect(matchX402Transfers([transfer("0xt1", 1, BUYER, PAYOUT)], [])).toEqual([]);
    expect(matchX402Transfers([transfer("0xt1", 1, BUYER, PAYOUT)], [authUsed("0xt2", BUYER)])).toEqual([]);
    expect(matchX402Transfers([transfer("0xt1", 1, BUYER, PAYOUT)], [authUsed("0xt1", SELLER)])).toEqual([]);
  });
  it("counts the buyer's payment to a registrar, not the registrar passing it on", () => {
    const out = matchX402Transfers([transfer("0xt1", 1, BUYER, REGISTRAR), transfer("0xt1", 2, REGISTRAR, SAFE)], [authUsed("0xt1", BUYER)]);
    expect(out.map((p) => [p.payer, p.payTo])).toEqual([[BUYER, REGISTRAR]]);
  });
  it("ignores zero amounts, self-transfers and other events", () => {
    expect(matchX402Transfers([transfer("0xt1", 1, BUYER, PAYOUT, 0n)], [authUsed("0xt1", BUYER)])).toEqual([]);
    expect(matchX402Transfers([transfer("0xt1", 1, BUYER, BUYER)], [authUsed("0xt1", BUYER)])).toEqual([]);
    expect(matchX402Transfers([{ ...transfer("0xt1", 1, BUYER, PAYOUT), topics: ["0x" + "9".repeat(64), topic(BUYER), topic(PAYOUT)] }], [authUsed("0xt1", BUYER)])).toEqual([]);
  });
});

describe("nextScan", () => {
  it("scans everything together once level, one chunk at a time, up to the head", () => {
    const w = [{ address: PAYOUT, scannedTo: 100 }, { address: SAFE, scannedTo: 100 }];
    expect(nextScan(w, 1000, 300)).toEqual({ addresses: [PAYOUT, SAFE], fromBlock: 101, toBlock: 400 });
    expect(nextScan(w, 150, 300)).toEqual({ addresses: [PAYOUT, SAFE], fromBlock: 101, toBlock: 150 });
    expect(nextScan(w, 100)).toBeNull();
    expect(nextScan([], 100)).toBeNull();
  });
  it("lets a new address catch up from the start on its own, then joins the rest", () => {
    const w = [{ address: PAYOUT, scannedTo: INDEX_START_BLOCK + 1_000_000 }, { address: SAFE, scannedTo: INDEX_START_BLOCK - 1 }];
    const first = nextScan(w, 2_000_000_000, 10)!;
    expect(first).toEqual({ addresses: [SAFE], fromBlock: INDEX_START_BLOCK, toBlock: INDEX_START_BLOCK + 9 });
    const level = [{ address: PAYOUT, scannedTo: 500 }, { address: SAFE, scannedTo: 500 }];
    expect(nextScan(level, 600)!.addresses).toEqual([PAYOUT, SAFE]);
  });
});

describe("aggregatePayers", () => {
  const listing = { id: "L1", seller: SELLER, addresses: [PAYOUT, REGISTRAR] };
  const other = { id: "L2", seller: SELLER, addresses: [SAFE] };
  const pays = (payer: string, payTo: string, n = 1) => Array.from({ length: n }, () => ({ payer, payTo }));

  it("counts distinct outside payers to the payout wallet and contract endpoints", () => {
    const s = aggregatePayers([...pays(addr("1"), PAYOUT, 3), ...pays(addr("2"), REGISTRAR), ...pays(addr("3"), PAYOUT)], [listing], new Map(), 3).get("L1")!;
    expect(s).toMatchObject({ real: 3, repeat: 1, shown: true });
  });
  it("never counts the seller's own wallets, including payout wallets of their other listings", () => {
    const s = aggregatePayers([...pays(SELLER, PAYOUT), ...pays(SAFE, PAYOUT), ...pays(addr("1"), PAYOUT)], [listing, other], new Map(), 1).get("L1")!;
    expect(s.real).toBe(1);
  });
  it("lists named payers, most payments first, and adds grouped counts", () => {
    const names = new Map([[addr("1"), "alice.hoodfi.eth"], [addr("2"), "bob.eth"]]);
    const s = aggregatePayers([{ payer: addr("1"), payTo: PAYOUT, n: 2 }, { payer: addr("2"), payTo: PAYOUT, n: 5 }, { payer: addr("3"), payTo: PAYOUT }], [listing], names, 3).get("L1")!;
    expect(s.named).toEqual([{ name: "bob.eth", payments: 5 }, { name: "alice.hoodfi.eth", payments: 2 }]);
    expect(s).toMatchObject({ real: 3, repeat: 2 });
  });
  it("hides a listing below the threshold, and its numbers do not sort", () => {
    const s = aggregatePayers(pays(addr("1"), PAYOUT), [listing], new Map([[addr("1"), "a.eth"]]), 3).get("L1")!;
    expect(s.shown).toBe(false);
    expect(payerSortKey(s)).toEqual([0, 0]);
    expect(payerSortKey(undefined)).toEqual([0, 0]);
  });
  it("matches addresses in any letter case", () => {
    const s = aggregatePayers(pays(addr("1").toUpperCase().replace("0X", "0x"), PAYOUT.toUpperCase().replace("0X", "0x")), [listing], new Map(), 1).get("L1")!;
    expect(s.real).toBe(1);
  });
});

describe("isPartnerRegistryName", () => {
  it("features HoodFi and x402 Identity names only", () => {
    for (const n of ["hoodfi.402api.eth", "agent.402bot.eth", "x.402mcp.eth", "gm.hoodfi.eth", " GM.HOODFI.ETH "]) expect(isPartnerRegistryName(n)).toBe(true);
    for (const n of ["vitalik.eth", "x402.asi", "hoodfi.eth", "fakehoodfi.eth", "a.hoodfi.eth.evil.com", null, undefined, ""]) expect(isPartnerRegistryName(n)).toBe(false);
  });
});

describe("operator wallets", () => {
  it("never count as payers, on any seller's listing", () => {
    const op = addr("e");
    const s = aggregatePayers([{ payer: op, payTo: PAYOUT, n: 9 }, { payer: addr("1"), payTo: PAYOUT }], [{ id: "L1", seller: SELLER, addresses: [PAYOUT] }], new Map([[op, "me.asi"]]), 1, new Set([op])).get("L1")!;
    expect(s).toMatchObject({ real: 1, named: [] });
  });
  it("parses the secret leniently and lower-cases it", async () => {
    const { parseWalletList } = await import("@/lib/payers");
    expect([...parseWalletList(` ${addr("A").toUpperCase().replace("0X", "0x")}, not-an-address,,${addr("b")}\n`)]).toEqual([addr("a"), addr("b")]);
    expect(parseWalletList(undefined).size).toBe(0);
  });
});
