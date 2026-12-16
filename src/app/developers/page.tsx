import type { Metadata } from "next";
import { USDG } from "@/lib/chains";

export const metadata: Metadata = { title: "Developers", description: "x402 facilitator for Robinhood Chain, discovery feed, integration snippets, and how agents pay safely." };

const verifySecret = `// Your API, behind the x402Fi gateway: reject calls that skip the paywall.
app.use((req, res, next) => {
  if (req.get("x-x402fi-secret") !== process.env.X402FI_SECRET) return res.status(403).end();
  // Optional: who paid for this call
  req.payer = req.get("x-x402fi-payer");
  next();
});`;

const selfHost = `// Self-hosted paywall that uses the x402Fi facilitator (Robinhood Chain, USDG).
// payTo must be the payout wallet of a listing on x402Fi (a native listing counts).
const FACILITATOR = "https://x402fi.dev/api/facilitator";
const requirements = {
  scheme: "exact",
  network: "eip155:4663",
  amount: "10000",                      // 0.01 USDG (6 decimals); x402Fi minimum
  asset: "${USDG.address}",
  payTo: "0xYourWallet",
  maxTimeoutSeconds: 120,
  extra: { name: "${USDG.eip712.name}", version: "${USDG.eip712.version}" },
};

app.get("/rates", async (req, res) => {
  const header = req.get("payment-signature") ?? req.get("x-payment");
  if (!header) {
    const pr = { x402Version: 2, resource: { url: req.url, description: "FX rates", mimeType: "application/json" }, accepts: [requirements] };
    return res.status(402).set("PAYMENT-REQUIRED", Buffer.from(JSON.stringify(pr)).toString("base64")).json(pr);
  }
  const paymentPayload = JSON.parse(Buffer.from(header, "base64").toString());
  const body = JSON.stringify({ paymentPayload, paymentRequirements: requirements });
  const v = await fetch(FACILITATOR + "/verify", { method: "POST", headers: { "content-type": "application/json" }, body }).then(r => r.json());
  if (!v.isValid) return res.status(402).json({ error: v.invalidReason });

  const data = await computeRates();                         // do the work
  const s = await fetch(FACILITATOR + "/settle", { method: "POST", headers: { "content-type": "application/json" }, body }).then(r => r.json());
  if (!s.success) return res.status(402).json({ error: s.errorReason });
  res.set("PAYMENT-RESPONSE", Buffer.from(JSON.stringify(s)).toString("base64")).json(data);
});`;

// Kept in step with scripts/pay-guarded.mjs and test/buyer-guard.test.ts (which runs this recipe offline).
const guardedPay = `// npm install wormhole-x402 viem
import { evmQuoteFromRequirements, guardEvmSigner } from "wormhole-x402/evm";
import { inspectQuoteText } from "wormhole-x402/quotetext";

const USDG = "${USDG.address}";

// 1. Get the price. A 402 is the seller's text: scan it before a model reads it.
const pr = await (await fetch(url)).json();                 // HTTP 402
if (inspectQuoteText(pr).decision !== "allow") throw new Error("402 carries injected text");
const req = pr.accepts.find((a) => a.network === "eip155:4663");

// 2. Sign only through the guard. The quote comes from the 402, never from the model;
//    the cap comes from you. Any other payee, amount, token or chain, a long-lived
//    authorization, or any other signing request is refused.
const wallet = guardEvmSigner(account, () => evmQuoteFromRequirements(req), {
  spendPolicy: {
    maxPerPayment: { [USDG]: "50000" },     // $0.05 per call
    maxTotal:      { [USDG]: "5000000" },   // $5 over this wallet guard's life
  },
});
const now = BigInt(Math.floor(Date.now() / 1000));
const signature = await wallet.signTypedData({
  domain: { name: req.extra.name, version: req.extra.version, chainId: 4663, verifyingContract: req.asset },
  types: { TransferWithAuthorization: [ /* from, to, value, validAfter, validBefore, nonce */ ] },
  primaryType: "TransferWithAuthorization",
  message: { from: account.address, to: req.payTo, value: BigInt(req.amount),
             validAfter: now - 60n, validBefore: now + BigInt(req.maxTimeoutSeconds), nonce },
});

// 3. Pay: the same request, with the signed authorization.
const res = await fetch(url, { headers: { "PAYMENT-SIGNATURE": base64(JSON.stringify(
  { x402Version: 2, resource: pr.resource, accepted: req, payload: { signature, authorization } })) } });

// 4. Check what arrived before the model reads it.
const bytes = new Uint8Array(await res.arrayBuffer());
if (sha256hex(bytes) !== res.headers.get("x-x402fi-response-sha256")) throw new Error("not the response on the receipt");
const text = new TextDecoder().decode(bytes);
const body = (() => { try { return JSON.parse(text); } catch { return text; } })();
if (inspectQuoteText(body).decision === "refuse") throw new Error("paid response carries injected text");`;

const listFromCode = `// List a service from code: no browser, no wallet pop-up. npm install viem
import { createSiweMessage } from "viem/siwe";
import { privateKeyToAccount } from "viem/accounts";

const X = "https://x402fi.dev";
const account = privateKeyToAccount(process.env.SELLER_KEY);   // or any viem account

// 1. Sign in: a standard EIP-4361 (SIWE) message. Free, moves nothing.
const { nonce } = await (await fetch(X + "/api/auth/nonce")).json();    // valid 10 min, single use
const message = createSiweMessage({
  domain: "x402fi.dev", uri: X, version: "1", chainId: 1,
  address: account.address, nonce,
  statement: "Sign in to x402Fi. This does not cost anything or move funds.",
});
const signature = await account.signMessage({ message });                // personal_sign
const login = await fetch(X + "/api/auth/verify", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ message, signature }),
});
if (!login.ok) throw new Error((await login.json()).error);
const cookie = login.headers.get("set-cookie").split(";")[0];            // x402fi_session, 7 days

// 2. Publish.
const r = await fetch(X + "/api/listings", {
  method: "POST", headers: { "content-type": "application/json", cookie },
  body: JSON.stringify({
    name: "Acme Rates",                         // 3-60 characters
    summary: "Live FX rates for 40 currency pairs.",   // 10-140 characters
    description: "",                            // optional, up to 2,000
    category: "Market data",                    // see the list below
    upstreamUrl: "https://api.acme.com",        // can't be changed after publishing
    payTo: "0xYourPayoutWallet",                // on Robinhood Chain
    dailyCap: "50",                             // optional: max USDG of sales per UTC day, then 429
    identityName: "acme.hoodfi.eth",            // optional: your payee name (see Name below)
    logoUrl: "https://acme.com/logo.png",       // optional: https:// or ipfs:// image, square works best
    websiteUrl: "https://acme.com",             // optional
    xHandle: "@acme",                           // optional
    publish: true,
    endpoints: [                                // up to 20; at least one paid
      { method: "GET", path: "/rates", price: "0.01",
        exampleRequest: "?pair=EURUSD", exampleResponse: '{"pair":"EURUSD","rate":1.08}' },
      { method: "POST", path: "/convert", price: "0.02",
        exampleBody: '{"from":"EUR","to":"USD","amount":100}' },
    ],
  }),
});
const out = await r.json();       // 201 { id, slug, upstreamSecret }; 422 { errors: { field: message } }
// Keep upstreamSecret: paid calls reach your API with it in X-X402Fi-Secret.`;

const listName = `// Name (optional): a HoodFi name, all on Robinhood Chain. npm install @x402identity/widget-core
// 1. Is it free, and what does it cost?   (4+ characters: $3 USDG)
GET  /api/names/suggest?label=acme        → { suggestions: [{ label, hoodfi: { available, priceAtomic } }] }

// 2. Register it: an ordinary x402 purchase from the HoodFi Names listing.
//    The name goes to the wallet that pays, which must be the wallet you signed in with.
POST /g/hoodfi-names/register/acme        → 402, pay it like any endpoint (see Paying safely)

// 3. Point it at your listing: ONE transaction to the HoodFi registry (ETH gas on Robinhood Chain).
const REGISTRY = "0xf2bABA012244bdD7445129597350054E1B3aEe5C";      // also the resolver
const node = namehash("acme.hoodfi.eth");
const plan = planPayeeRecords(
  ["https://x402fi.dev"],                       // a native listing: your own origin instead
  [{ network: "eip155:4663", payTo: "0xYourPayoutWallet" }],
);                                              // merge any origins / payto already on the name
await wallet.writeContract({ address: REGISTRY, abi: multicallAbi, functionName: "multicall",
  args: [buildPayeeCalls(node, plan)] });       // check the receipt: a revert does not throw

// 4. Check it, then publish with identityName (or PATCH it onto a live listing).
GET  /api/names/check?name=acme.hoodfi.eth&payTo=0x…[&upstream=https://api.acme.com]
                                          → { state: "verified" | "mismatch" | "unknown", reasonText }`;

const listTestReview = `// Test (optional, before publishing): call one endpoint once, unpaid.
POST /api/listings/check-upstream   { "url": "https://api.acme.com/rates?pair=EURUSD", "method": "GET" }
                                  → { ok, status, ms, contentType, sample }

// Review (optional, after publishing): ask HEY Research Lab for a paid review of your endpoints.
POST /api/reviews   { "listingId": "<id from publish>", "contact": "you@acme.com or @acme",
                      "repoUrl": "https://github.com/acme/api", "commit": "<hash>", "note": "…",
                      "endpointKeys": ["GET /rates"] }    // optional: all live endpoints by default
                  → { ok, requested, skipped }

// Later, with the same session:
GET   /api/listings                     your listings
PATCH /api/listings/{id}                { logoUrl, websiteUrl, xHandle, status: "live" | "paused",
                                          payTo, identityName, rotateSecret: true }   // send only what changes`;

const payeeExt = `// Name the payee in your 402 so agents can verify you (x402 payee-name extension)
"extensions": { "payee-name": { "info": { "name": "yourco.402api.eth" } } }

// Check your own endpoint (add --name yourco.402api.eth to preview before you ship):
npx @x402identity/payee check https://api.yourco.com/v1/paid-route

// Agents check it with:
import { verifyPayee, viemReader } from "@x402identity/payee";
const verdicts = await verifyPayee(paymentRequired, origin, viemReader(mainnetClient));`;

const payeePriors = `// Paying with @priors/x402? The payee check is one line.
import { viemReader } from "@x402identity/payee";
import { payeeCheck } from "@x402identity/payee/priors";

const payer = createPayer({ signer, /* ... */ beforePay: payeeCheck({ reader: viemReader(mainnetClient) }) });
// A payee whose name does not list this origin and payTo is refused before anything is signed:
// e.code === "BEFORE_PAY_REFUSED", e.cause.verdict says why.`;

export default function Developers() {
  return (
    <div className="mx-auto max-w-4xl px-4 pt-14 sm:px-6">
      <p className="eyebrow">Developers</p>
      <h1 className="display mt-3 text-5xl sm:text-6xl">x402 on Robinhood Chain, <span className="italic">open.</span></h1>
      <p className="mt-5 text-lg text-ink-2">
        The no-code gateway covers most sellers. If you run your own server, use the same public facilitator and discovery feed. Building an agent that pays? Start with <a className="underline" href="#paying-safely">paying safely</a>.
      </p>
      <a
        href="https://github.com/RWA-ID/x402fi"
        target="_blank"
        rel="noopener noreferrer"
        className="mt-6 inline-flex items-center gap-2 rounded-full border border-line px-4 py-2 text-sm text-ink-2 hover:border-ink-3 hover:text-ink"
      >
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden>
                <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
              </svg>
        x402Fi is open source (Apache-2.0): RWA-ID/x402fi
      </a>

      <Section id="gateway" title="Behind the gateway">
        <p>Paid calls reach your API with two extra headers: <code className="font-mono">X-X402Fi-Secret</code> (from your listing) and <code className="font-mono">X-X402Fi-Payer</code>. Check the secret so the paywall can&apos;t be bypassed. A forwarded call has been checked (signature, amount, balance, and the funds are reserved against the buyer&apos;s other calls in flight) but it is settled only after your API answers 2xx. The gateway sets both headers itself and drops any <code className="font-mono">X-X402Fi-*</code> header a caller sends.</p>
        <Code>{verifySecret}</Code>
      </Section>

      <Section id="list-from-code" title="List from code">
        <p>An agent or a script can do everything the <a className="underline" href="/sell/new">listing wizard</a> does, with no browser and no wallet pop-up: Service and Endpoints, Name, Test, Review and Publish. Sign-in is a standard Sign-In with Ethereum (EIP-4361) message that any wallet able to <code className="font-mono">personal_sign</code> can sign, including smart wallets (ERC-1271/6492). It is free and moves nothing. The session is an <code className="font-mono">x402fi_session</code> cookie that lasts 7 days; send it with every call below. The payout wallet does not have to be the wallet that signs in.</p>
        <p className="mt-3">
          All of it in one runnable script:{" "}
          <a className="font-mono underline" href="https://github.com/RWA-ID/x402fi/blob/main/scripts/list-from-code.mjs" target="_blank" rel="noopener noreferrer">scripts/list-from-code.mjs</a>
          . Give it your listing as JSON; <code className="font-mono">DRY_RUN=1</code> runs only the read-only checks.
        </p>

        <h3 className="mt-8 font-mono text-lg text-ink">Sign in, Service, Endpoints, Publish</h3>
        <Code>{listFromCode}</Code>
        <ul className="mt-4 list-disc space-y-2 pl-5 text-sm">
          <li><strong className="text-ink">Categories:</strong> Market data, AI &amp; agents, Research, Compliance &amp; KYB, Data feeds, Developer tools, Other.</li>
          <li><strong className="text-ink">Prices</strong> are in USDG, from $0.01 to $1,000 per call. Add <code className="font-mono">&quot;pricing&quot;: &quot;free&quot;</code> to an endpoint to forward it without payment. A POST endpoint&apos;s <code className="font-mono">exampleBody</code> is the JSON buyers see and Try it sends.</li>
          <li><strong className="text-ink">Already serve your own x402 402?</strong> Send <code className="font-mono">&quot;native&quot;: true</code> and leave out prices and <code className="font-mono">payTo</code>: x402Fi reads them from your 402 and only lists you. Selling time rather than calls? Add <code className="font-mono">&quot;priceUnit&quot;: &quot;minute&quot;</code> to an endpoint when your 402 charges a per-minute rate times the minutes asked for, and make its example ask for one minute: buyers then see &quot;$0.10 per minute&quot;, not &quot;per call&quot;. Endpoints x402Fi charges for are always per call.</li>
          <li>Leave out <code className="font-mono">publish</code> to save a draft instead of going live.</li>
        </ul>

        <h3 className="mt-8 font-mono text-lg text-ink">Name (optional)</h3>
        <p className="mt-2">A payee name lets buyers check onchain that this service and this wallet are yours, and gives your listing the <strong className="text-ink">Verified payee</strong> badge. From code, use a <strong className="text-ink">HoodFi name</strong> (<span className="font-mono">yourname.hoodfi.eth</span>): it is bought with USDG over x402 and set up in one Robinhood Chain transaction, so nothing touches Ethereum mainnet. The name must be held by the wallet you signed in with. x402 Identity names (<span className="font-mono">.402api.eth</span> and others) are minted on Ethereum, so they are offered in the wizard only.</p>
        <Code>{listName}</Code>

        <h3 className="mt-8 font-mono text-lg text-ink">Test and Review (optional)</h3>
        <Code>{listTestReview}</Code>
        <p className="mt-3 text-sm">A review request needs a contact (3 to 200 characters); the repository link must be https and the commit a 7 to 64 character hex hash. The listing is live either way. A review is paid to HEY Research Lab directly, after a quote (<a className="underline" href="https://heyresearch.xyz/security" target="_blank" rel="noopener noreferrer">prices</a>); the request stays private until HEY accepts it, and the listing then shows &quot;Review in progress&quot; until HEY signs off.</p>
      </Section>

      <Section id="facilitator" title="Facilitator">
        <p>x402 v2, scheme <code className="font-mono">exact</code>, network <code className="font-mono">eip155:4663</code>, asset USDG. x402Fi pays the gas for settlement and never holds funds. Because it pays the gas, the facilitator settles only to the payout wallet of a listing on x402Fi (list your own x402 endpoint as a native listing to use it), at least $0.01, and never a transfer to the payer itself; anything else is refused with <code className="font-mono">pay_to_not_listed</code>, <code className="font-mono">amount_below_minimum</code> or <code className="font-mono">self_transfer</code>. Each payout wallet gets 200 settlements a day through the facilitator (it resets at 00:00 UTC); past that, <code className="font-mono">/verify</code> answers <code className="font-mono">payee_daily_settle_limit</code> and <code className="font-mono">/settle</code> answers 429. Need more? Write to contact@x402fi.dev. Sales through the x402Fi gateway are not counted: they have their own limit of 1,000 settlements per payout wallet a day (HTTP 429 <code className="font-mono">gateway_daily_settle_limit</code>, nothing charged), and a payout wallet cannot pay its own listing (<code className="font-mono">self_transfer</code>).</p>
        <ul className="mt-3 space-y-1 font-mono text-sm">
          <li>POST /api/facilitator/verify</li>
          <li>POST /api/facilitator/settle</li>
          <li>GET  /api/facilitator/supported</li>
        </ul>
        <Code>{selfHost}</Code>
      </Section>

      <Section id="paying-safely" title="Paying safely (for agents)">
        <p>
          An agent that pays per call is spending real money on text written by strangers. Four checks keep it honest, using{" "}
          <a className="underline" href="https://github.com/runningoffcode/agent-wormhole/tree/main/x402-guard" target="_blank" rel="noopener noreferrer">wormhole-x402</a>{" "}
          by AgentWormhole: open source, offline, and Robinhood Chain USDG is in its trusted domains.
        </p>
        <ol className="mt-4 list-decimal space-y-2 pl-5">
          <li><strong className="text-ink">Scan the 402 before a model reads it.</strong> Descriptions are written by the seller and can carry instructions aimed at your agent.</li>
          <li><strong className="text-ink">Sign only through the guard.</strong> <code className="font-mono">guardEvmSigner</code> wraps your wallet so that the only thing it signs is the payment the 402 asked for: the quoted payee, amount, token and chain, for a short window. Everything else it refuses, including approvals and permits.</li>
          <li><strong className="text-ink">Set a spending cap.</strong> If the seller is the attacker, a matching payment can still be for your whole balance. <code className="font-mono">spendPolicy</code> is the one control that needs your numbers, so it is off until you set it.</li>
          <li><strong className="text-ink">Check what arrived.</strong> x402Fi puts the SHA-256 of every paid response on its receipt and in <code className="font-mono">X-X402Fi-Response-SHA256</code>; compare it with the bytes you got, and scan the text before your agent trusts it because it paid.</li>
        </ol>
        <Code>{guardedPay}</Code>
        <p className="mt-3 text-sm">
          The complete, runnable version is{" "}
          <a className="font-mono underline" href="https://github.com/RWA-ID/x402fi/blob/main/scripts/pay-guarded.mjs" target="_blank" rel="noopener noreferrer">scripts/pay-guarded.mjs</a>
          , and{" "}
          <a className="font-mono underline" href="https://github.com/RWA-ID/x402fi/blob/main/test/buyer-guard.test.ts" target="_blank" rel="noopener noreferrer">test/buyer-guard.test.ts</a>{" "}
          runs this recipe against x402Fi&apos;s own 402s, including the payments it must refuse.
        </p>
        <p className="mt-3 text-sm">
          Scan JSON responses as parsed values, as above: the scanner treats quoted text as someone describing an attack rather than making one, and in raw JSON every value is quoted.
          A clean scan catches careless injections; it does not prove a seller is honest. The guard and the cap are what hold.
          To check <em>who</em> you are paying, add the <a className="underline" href="#payee">verified payee</a> check. Using <code className="font-mono">@priors/x402</code>? It is one line.
        </p>
      </Section>

      <Section id="discovery" title="Discovery">
        <p>Every paid endpoint is published in a Bazaar-style feed that agents and indexers can crawl: <a className="font-mono underline" href="/api/discovery/resources">/api/discovery/resources</a> (JSON), with a readable view at <a className="underline" href="/discovery">/discovery</a>. Each item carries the <code className="font-mono">bazaar</code> extension (method, parameters, body, example output) and the feed takes <code className="font-mono">type</code>, <code className="font-mono">payTo</code>, <code className="font-mono">network</code>, <code className="font-mono">limit</code> and <code className="font-mono">offset</code>. Official x402 SDKs pointed at the facilitator find it at <span className="font-mono">/api/facilitator/discovery/resources</span>.</p>
      </Section>

      <Section id="mcp" title="MCP server">
        <p>Claude, Cursor and other MCP clients can search x402Fi directly. Add this URL as a remote MCP server (Streamable HTTP, no sign-in):</p>
        <Code>{"https://x402fi.dev/mcp"}</Code>
        <p className="mt-3">Tools: <code className="font-mono">search_services</code>, <code className="font-mono">get_listing</code> (how to call each endpoint) and <code className="font-mono">get_payment_requirements</code> (the exact 402 for a request), <code className="font-mono">call_service</code> and <code className="font-mono">complete_call</code>. <code className="font-mono">call_service</code> takes the payer&apos;s wallet address and a <code className="font-mono">max_price_usd</code> budget; for a paid endpoint it returns EIP-712 typed data for the payer&apos;s own wallet to sign (PayBox, MetaMask, any EIP-712 signer). <code className="font-mono">complete_call</code> sends the signed call: x402Fi checks the payment again, calls the service and settles only after it answers successfully. x402Fi never holds a key, so the checks in <a className="underline" href="#paying-safely">paying safely</a> still apply. Services paid directly to the seller work the same way, but the seller settles them, so x402Fi cannot promise a charge only on success; <code className="font-mono">complete_call</code> reads the chain to tell you whether you were charged. Selling natively? Your 402 must ask to be paid to your listing&apos;s payout wallet: the MCP refuses any other <code className="font-mono">payTo</code>, so after changing wallets, update the listing too.</p>
      </Section>

      <Section id="payee" title="Verified payee">
        <Code>{payeeExt}</Code>
        <p className="mt-3">Spec: <a className="underline" href="https://github.com/RWA-ID/x402-Identity/blob/main/specs/extensions/payee-name.md">payee-name extension</a>. Records: <code className="font-mono">org.x402.origins</code> and the Robinhood Chain address (coin type 2147488311).</p>
        <div className="mt-6"><Code>{payeePriors}</Code></div>
        <p className="mt-3 text-sm">
          A 402 with no payee name is paid unless you pass <code className="font-mono">missing: &quot;require&quot;</code>. When the chain cannot answer, the payment is held unless you pass <code className="font-mono">inconclusive: &quot;allow&quot;</code>; a payee that does not match is always refused. Needs an <code className="font-mono">@priors/x402</code> release that passes <code className="font-mono">extensions</code> to <code className="font-mono">beforePay</code> (<a className="underline" href="https://github.com/priors-agents/priors/pull/26" target="_blank" rel="noopener noreferrer">priors#26</a>); on an older one the hook refuses every payment and says why. Details in the{" "}
          <a className="underline" href="https://github.com/RWA-ID/x402-Identity/tree/main/packages/payee#check-payees-before-paying-with-priors-x402identitypayeepriors" target="_blank" rel="noopener noreferrer">package README</a>.
        </p>
      </Section>

      <Section id="usdg" title="USDG details">
        <dl className="grid gap-2 font-mono text-sm sm:grid-cols-[10rem_1fr]">
          <dt className="text-ink-3">Address</dt><dd className="break-all">{USDG.address}</dd>
          <dt className="text-ink-3">Decimals</dt><dd>{USDG.decimals}</dd>
          <dt className="text-ink-3">EIP-712 domain</dt><dd>name &quot;{USDG.eip712.name}&quot;, version &quot;{USDG.eip712.version}&quot;, chainId 4663</dd>
          <dt className="text-ink-3">Transfer</dt><dd>transferWithAuthorization (EIP-3009, v/r/s)</dd>
        </dl>
      </Section>
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="mt-14 scroll-mt-24 text-ink-2">
      <h2 className="display mb-4 text-4xl text-ink">{title}</h2>
      {children}
    </section>
  );
}

function Code({ children }: { children: string }) {
  return <pre className="mt-4 overflow-x-auto rounded-lg bg-forest p-4 font-mono text-[0.78rem] leading-relaxed text-forest-ink">{children}</pre>;
}
