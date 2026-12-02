#!/usr/bin/env node
// Listing reach report: page views, unique visitors, Try it presses, agent lookups (MCP) and paid
// calls per live listing, from D1. Read-only.
//
//   node scripts/stats.mjs [days=30] [--remote]
//
// Without --remote it reads the local dev database (wrangler's --local).
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const days = Math.max(1, Math.min(365, Number(args.find((a) => /^\d+$/.test(a)) ?? 30)));
const since = Math.floor(Date.now() / 86_400_000) * 86_400 - (days - 1) * 86_400;

const sql = `
SELECT l.slug,
  COALESCE(SUM(CASE WHEN s.event='view' THEN s.count END), 0) AS views,
  COALESCE(SUM(CASE WHEN s.event='visitor' THEN s.count END), 0) AS visitors,
  COALESCE(SUM(CASE WHEN s.event='try' THEN s.count END), 0) AS tries,
  COALESCE(SUM(CASE WHEN s.event='agent' THEN s.count END), 0) AS agents,
  (SELECT COUNT(*) FROM payments p WHERE p.listing_id = l.id AND p.status = 'settled' AND p.created_at >= ${since}) AS paid
FROM listings l LEFT JOIN listing_stats s ON s.listing_id = l.id AND s.day >= ${since}
WHERE l.status = 'live'
GROUP BY l.id ORDER BY views DESC, paid DESC, l.slug`;

const out = execFileSync("npx", ["wrangler", "d1", "execute", "x402fi", remote ? "--remote" : "--local", "--json", "--command", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const rows = JSON.parse(out)[0]?.results ?? [];
const cols = ["slug", "views", "visitors", "tries", "agents", "paid"];
const width = Object.fromEntries(cols.map((c) => [c, Math.max(c.length, ...rows.map((r) => String(r[c]).length))]));
const line = (r) => cols.map((c) => (c === "slug" ? String(r[c]).padEnd(width[c]) : String(r[c]).padStart(width[c]))).join("  ");
console.log(`Last ${days} day(s), UTC, ${remote ? "production" : "local"} D1 (tries = Try it presses, agents = MCP get_listing)\n`);
console.log(line(Object.fromEntries(cols.map((c) => [c, c]))));
for (const r of rows) console.log(line(r));
const sum = (c) => rows.reduce((a, r) => a + Number(r[c]), 0);
console.log(`\n${rows.length} live listings · ${sum("views")} views · ${sum("visitors")} visitors · ${sum("tries")} Try it · ${sum("agents")} agent lookups · ${sum("paid")} paid calls`);
