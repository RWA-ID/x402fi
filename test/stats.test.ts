import { describe, it, expect, beforeEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BUMP_SQL, PRUNE_VISITORS_SQL, VISIT_SQL, countableAgent, foldTotals, isBeaconEvent, sameOrigin, statDay, totalsSql, visitorKey,
} from "@/lib/stats";

/** The real schema: every migration, in order. */
function ledger() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(__dirname, "..", "migrations");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    for (const stmt of readFileSync(join(dir, f), "utf8").split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
  }
  // listing_stats references listings: two listings to count against.
  sqlite.exec("PRAGMA foreign_keys = OFF");
  return sqlite;
}

const DAY = statDay(Date.UTC(2026, 11, 2, 15, 0));
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

describe("listing stats SQL", () => {
  let db: DatabaseSync;
  const bump = (id: string, day: number, ev: string) => db.prepare(BUMP_SQL).run(id, day, ev);
  const visit = (id: string, day: number, v: string) => Number(db.prepare(VISIT_SQL).run(id, day, v).changes);
  const totals = (since: number, ids: string[]) =>
    foldTotals(db.prepare(totalsSql(ids.length)).all(since, ...ids) as { listing_id: string; event: string; n: number }[]);
  beforeEach(() => { db = ledger(); });

  it("counts per listing, day and event", () => {
    bump("a", DAY, "view"); bump("a", DAY, "view"); bump("a", DAY, "try"); bump("b", DAY, "agent");
    bump("a", DAY - 86_400, "view");
    const t = totals(DAY - 86_400, ["a", "b"]);
    expect(t.get("a")).toEqual({ views: 3, visitors: 0, tries: 1, agents: 0 });
    expect(t.get("b")).toEqual({ views: 0, visitors: 0, tries: 0, agents: 1 });
  });
  it("respects the window and the listing filter", () => {
    bump("a", DAY - 40 * 86_400, "view"); bump("a", DAY, "view"); bump("c", DAY, "view");
    const t = totals(DAY - 29 * 86_400, ["a"]);
    expect(t.get("a")?.views).toBe(1);
    expect(t.has("c")).toBe(false);
  });
  it("sees a visitor once per listing and day", () => {
    expect([visit("a", DAY, "k1"), visit("a", DAY, "k1"), visit("a", DAY, "k2"), visit("b", DAY, "k1"), visit("a", DAY + 86_400, "k1")]).toEqual([1, 0, 1, 1, 1]);
  });
  it("prunes visitor keys older than yesterday, keeps today and yesterday", () => {
    visit("a", DAY - 2 * 86_400, "old"); visit("a", DAY - 86_400, "yday"); visit("a", DAY, "today");
    db.prepare(PRUNE_VISITORS_SQL).run(DAY);
    const left = (db.prepare("SELECT visitor FROM listing_visitors ORDER BY day").all() as { visitor: string }[]).map((r) => r.visitor);
    expect(left).toEqual(["yday", "today"]);
  });
  it("ignores unknown events when folding", () => {
    expect(foldTotals([{ listing_id: "a", event: "nope", n: 5 }]).size).toBe(0);
  });
});

describe("who is counted", () => {
  it("counts browsers, not bots or scripts", () => {
    expect(countableAgent(CHROME)).toBe(true);
    expect(countableAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")).toBe(true);
    for (const ua of [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Twitterbot/1.0",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0 Safari/537.36",
      "curl/8.7.1", "python-requests/2.32", "node-fetch/1.0", "", null,
    ]) expect(countableAgent(ua)).toBe(false);
  });
  it("only takes beacons from the site itself", () => {
    expect(sameOrigin("https://x402fi.dev", "https://x402fi.dev")).toBe(true);
    expect(sameOrigin("https://evil.example", "https://x402fi.dev")).toBe(false);
    expect(sameOrigin(null, "https://x402fi.dev")).toBe(false);
  });
  it("accepts only view and try from browsers", () => {
    expect(isBeaconEvent("view")).toBe(true);
    expect(isBeaconEvent("try")).toBe(true);
    for (const v of ["visitor", "agent", "VIEW", 1, null]) expect(isBeaconEvent(v)).toBe(false);
  });
});

describe("visitor keys", () => {
  it("are stable within a salt and unlinkable across salts and listings", async () => {
    const a = await visitorKey("salt-1", "203.0.113.7", CHROME, "a");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(await visitorKey("salt-1", "203.0.113.7", CHROME, "a")).toBe(a);
    expect(await visitorKey("salt-2", "203.0.113.7", CHROME, "a")).not.toBe(a);
    expect(await visitorKey("salt-1", "203.0.113.7", CHROME, "b")).not.toBe(a);
    expect(a).not.toContain("203");
  });
  it("uses UTC day starts", () => {
    expect(statDay(Date.UTC(2026, 11, 2, 23, 59, 59))).toBe(Date.UTC(2026, 11, 2) / 1000);
    expect(statDay(Date.UTC(2026, 11, 3, 0, 0, 0))).toBe(Date.UTC(2026, 11, 3) / 1000);
  });
});
