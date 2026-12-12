import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { helperChainSupport, routeChainSupport, supportedChainSlugs } from "../src/chains.js";
import { COMPASS_URL, config } from "../src/config.js";
import { CDP_RESOURCE_DESCRIPTION_MAX } from "../src/x402.js";

const address = "0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea";
let server: Server;
let baseUrl: string;

before(async () => {
  server = createApp().listen(0);
  await new Promise<void>(resolve => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
});

describe("agent request validation", () => {
  it("rejects an unsupported chain from the free quote", async () => {
    const response = await fetch(`${baseUrl}/quote?address=${address}&chains=solana`);
    assert.equal(response.status, 400);
    const body = (await response.json()) as { details?: { fieldErrors?: { chains?: string[] } } };
    assert.match(body.details?.fieldErrors?.chains?.[0] ?? "", /Unsupported chain/);
  });

  it("does not produce a payable URL for an unsupported chain", async () => {
    const response = await fetch(`${baseUrl}/analyze?address=${address}&chains=solana`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { readyToPay: boolean; paidUrl: string | null };
    assert.equal(body.readyToPay, false);
    assert.equal(body.paidUrl, null);
  });

  it("produces a Robinhood Chain payable URL", async () => {
    const response = await fetch(`${baseUrl}/analyze?address=${address}&chains=robinhood`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { readyToPay: boolean; paidUrl: string | null };
    assert.equal(body.readyToPay, true);
    assert.match(body.paidUrl ?? "", /chains=robinhood/);
  });

  it("negotiates Robinhood reports with Bazaar discovery metadata", async () => {
    const response = await fetch(`${baseUrl}/portfolio?address=${address}&chains=robinhood`);
    assert.equal(response.status, 402);

    const paymentRequired = response.headers.get("payment-required");
    assert.ok(paymentRequired);
    const challenge = JSON.parse(Buffer.from(paymentRequired, "base64url").toString("utf8")) as {
      resource?: { url?: string; description?: string };
      extensions?: { bazaar?: unknown };
    };
    assert.equal(challenge.resource?.url, "https://walletlens.wallyweb.com/portfolio");
    assert.match(challenge.resource?.description ?? "", /Robinhood Stock Tokens/);
    assert.match(challenge.resource?.description ?? "", /\$0\.005/);
    assert.match(challenge.resource?.description ?? "", /\/wallet-report/);
    assert.ok(challenge.extensions?.bazaar);
  });

  it("prices portfolio and tx-history below the bundled wallet report", async () => {
    const prices = new Map<string, { amount?: string; description?: string }>();
    for (const path of ["/portfolio", "/tx-history", "/wallet-report"]) {
      const response = await fetch(`${baseUrl}${path}?address=${address}&chains=base&limit=1`);
      assert.equal(response.status, 402);
      const header = response.headers.get("payment-required");
      assert.ok(header);
      const challenge = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as {
        accepts?: Array<{ amount?: string; network?: string }>;
        resource?: { description?: string };
      };
      prices.set(path, {
        amount: challenge.accepts?.[0]?.amount,
        description: challenge.resource?.description
      });
      assert.equal(challenge.accepts?.[0]?.network, "eip155:8453");
    }

    assert.equal(prices.get("/portfolio")?.amount, "5000");
    assert.equal(prices.get("/tx-history")?.amount, "5000");
    assert.equal(prices.get("/wallet-report")?.amount, "20000");
    assert.match(prices.get("/tx-history")?.description ?? "", /\$0\.005/);
    assert.match(prices.get("/tx-history")?.description ?? "", /\/wallet-report/);
    assert.match(prices.get("/wallet-report")?.description ?? "", /\$0\.02/);
    assert.match(prices.get("/wallet-report")?.description ?? "", /Robinhood Stock Token/);
  });

  it("keeps every 402 resource description inside the CDP verify limit", async () => {
    assert.ok(CDP_RESOURCE_DESCRIPTION_MAX <= 500);

    for (const path of ["/portfolio", "/tx-history", "/wallet-report"]) {
      const response = await fetch(`${baseUrl}${path}?address=${address}&chains=base&limit=1`);
      assert.equal(response.status, 402);
      const header = response.headers.get("payment-required");
      assert.ok(header);
      const challenge = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as {
        resource?: { description?: string; url?: string; mimeType?: string; serviceName?: string; tags?: string[] };
        accepts?: Array<{ payTo?: string; asset?: string }>;
      };
      const description = challenge.resource?.description ?? "";
      assert.ok(description.length > 0, `${path} description is empty`);
      assert.match(description, /^Use when an agent needs /);
      assert.match(description, /wallet portfolio on Base|transfer history on Base/);
      assert.match(description, /Robinhood Stock Tokens/);
      assert.match(description, /wallet report/);
      assert.match(description, /Base, Ethereum, Optimism, Arbitrum, Polygon/);
      assert.match(description, /Robinhood Chain/);
      assert.ok(
        description.length <= CDP_RESOURCE_DESCRIPTION_MAX,
        `${path} resource.description is ${description.length} characters; CDP rejects verify above 500`
      );
      assert.equal(challenge.resource?.serviceName, "walletLens");
      assert.deepEqual(challenge.resource?.tags, ["wallet", "portfolio", "transfers", "robinhood", "stock-tokens"]);
      assert.equal(challenge.resource?.mimeType, "application/json");
      assert.ok((challenge.resource?.url ?? "").length <= 2048);
      assert.ok((challenge.accepts?.[0]?.payTo ?? "").length <= 128);
      assert.ok((challenge.accepts?.[0]?.asset ?? "").length <= 128);
    }
  });

  it("routes combined portfolio and transaction intent to the wallet report", async () => {
    const query = encodeURIComponent(`show portfolio balances and transaction history for ${address} on base`);
    const response = await fetch(`${baseUrl}/ask?q=${query}`);
    const body = (await response.json()) as { detected: { recommendedEndpoint: string } };
    assert.equal(body.detected.recommendedEndpoint, "/wallet-report");
  });

  it("advertises the published MCP package in agent discovery", async () => {
    const response = await fetch(`${baseUrl}/discover`);
    const body = (await response.json()) as {
      mcp?: { package?: string; run?: string; paidTools?: string[] };
    };

    assert.equal(response.status, 200);
    assert.equal(body.mcp?.package, "@shawnwollenberg/walletlens-mcp@0.1.2");
    assert.match(body.mcp?.run ?? "", /npx --yes/);
    assert.deepEqual(body.mcp?.paidTools, ["get_portfolio", "get_tx_history", "get_wallet_report"]);
  });

  it("returns 402 for the queryless resource URL CDP crawls", async () => {
    for (const path of ["/portfolio", "/tx-history", "/wallet-report"]) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.equal(response.status, 402, path);
      const header = response.headers.get("payment-required");
      assert.ok(header);
      const challenge = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as {
        resource?: { url?: string };
        extensions?: { bazaar?: unknown };
      };
      assert.equal(challenge.resource?.url, `https://walletlens.wallyweb.com${path}`);
      assert.ok(challenge.extensions?.bazaar);
    }
  });

  it("rejects a paid attempt that omits the address before settlement", async () => {
    const response = await fetch(`${baseUrl}/portfolio?chains=base`, {
      headers: { "payment-signature": "not-a-payment" }
    });
    assert.equal(response.status, 400);
  });

  it("rejects an invalid paid-route address before payment middleware", async () => {
    const response = await fetch(`${baseUrl}/portfolio?address=not-an-address&chains=base`);
    assert.equal(response.status, 400);
  });

  it("serves local x402 catalogs on common agent discovery paths", async () => {
    for (const path of [
      "/v2/x402/discovery/resources",
      "/x402/discovery/resources",
      "/discovery/resources",
      "/.well-known/x402/discovery/resources",
      "/v1/x402/discovery/resources"
    ]) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        items?: Array<{ resource?: string; accepts?: Array<{ amount?: string; asset?: string }> }>;
        pagination?: { total?: number };
      };
      assert.equal(body.items?.length, 3);
      assert.equal(body.pagination?.total, 3);
      const amounts = new Map(
        (body.items ?? []).map(item => [new URL(item.resource ?? "http://invalid").pathname, item.accepts?.[0]?.amount])
      );
      assert.equal(amounts.get("/portfolio"), "5000");
      assert.equal(amounts.get("/tx-history"), "5000");
      assert.equal(amounts.get("/wallet-report"), "20000");
      assert.match(body.items?.[0]?.accepts?.[0]?.asset ?? "", /^0x[a-fA-F0-9]{40}$/);
    }
  });

  it("serves the 402index domain verification file without payment", async () => {
    const response = await fetch(`${baseUrl}/.well-known/402index-verify.txt`, { redirect: "manual" });
    assert.equal(response.status, 200);
    assert.equal(response.redirected, false);
    assert.equal(response.headers.get("location"), null);
    assert.match(response.headers.get("content-type") ?? "", /^text\/plain\b/);
    assert.equal(response.headers.get("payment-required"), null);
    assert.equal(response.headers.get("x-payment-required"), null);
    const body = await response.text();
    assert.equal(body, "1efcc9d778a63d9611a091e91e55e984ba86ab23c94eefb94a832c6093a11b5a\n");
  });

  it("returns API catalog metadata on observed discovery aliases", async () => {
    for (const path of ["/.well-known/api-catalog", "/apis.json"]) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as { openapi?: string; mcp?: { name?: string }; robinhoodPreview?: string };
      assert.match(body.openapi ?? "", /openapi\.json$/);
      assert.equal(body.mcp?.name, "io.github.shawnwollenberg/walletlens");
      assert.match(body.robinhoodPreview ?? "", /preview\/robinhood$/);
    }
  });

  it("answers HEAD paid-route probes without requiring an address", async () => {
    const response = await fetch(`${baseUrl}/wallet-report`, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("allow"), "GET, HEAD");
    assert.equal(response.headers.get("x-walletlens-required-parameter"), "address");
  });

  it("reports the CDP facilitator and per-route prices", async () => {
    const response = await fetch(`${baseUrl}/status`);
    const body = (await response.json()) as {
      payment?: {
        facilitator?: string;
        facilitatorUrl?: string;
        network?: string;
        bazaarEligible?: boolean;
        cdpAuthConfigured?: boolean;
        pricesUsd?: { portfolio?: string; txHistory?: string; walletReport?: string };
      };
    };
    assert.equal(response.status, 200);
    assert.equal(body.payment?.facilitator, "coinbase-cdp");
    assert.equal(body.payment?.facilitatorUrl, "https://api.cdp.coinbase.com/platform/v2/x402");
    assert.equal(body.payment?.network, "eip155:8453");
    assert.equal(body.payment?.bazaarEligible, true);
    assert.equal(body.payment?.cdpAuthConfigured, true);
    assert.deepEqual(body.payment?.pricesUsd, {
      portfolio: "0.005",
      txHistory: "0.005",
      walletReport: "0.02"
    });
  });

  it("states the same six chains per route, with the real feature limits", async () => {
    const response = await fetch(`${baseUrl}/status`);
    const body = (await response.json()) as {
      supportedChains?: string[];
      chainSupport?: {
        routes?: {
          portfolio?: { chains?: string[]; note?: string };
          txHistory?: { chains?: string[]; note?: string };
          walletReport?: { chains?: string[]; note?: string };
        };
        helpers?: { note?: string; chains?: string[] };
      };
      compass?: unknown;
    };
    assert.deepEqual(body.supportedChains, [...supportedChainSlugs]);
    assert.deepEqual(body.chainSupport?.routes?.portfolio?.chains, [...supportedChainSlugs]);
    assert.deepEqual(body.chainSupport?.routes?.txHistory?.chains, [...supportedChainSlugs]);
    assert.deepEqual(body.chainSupport?.routes?.walletReport?.chains, [...supportedChainSlugs]);
    assert.equal(body.chainSupport?.routes?.portfolio?.note, routeChainSupport.portfolio.note);
    assert.equal(body.chainSupport?.routes?.txHistory?.note, routeChainSupport.txHistory.note);
    assert.equal(body.chainSupport?.routes?.walletReport?.note, routeChainSupport.walletReport.note);
    assert.equal(body.chainSupport?.helpers?.note, helperChainSupport.note);
    assert.equal(body.compass, null);

    const discover = (await (await fetch(`${baseUrl}/discover`)).json()) as {
      chainSupport?: { routes?: { txHistory?: { note?: string } } };
    };
    assert.equal(discover.chainSupport?.routes?.txHistory?.note, routeChainSupport.txHistory.note);

    const docs = [
      "public/index.html",
      "public/llms.txt",
      "public/llms-full.txt",
      "docs/walletlens-agent-skill.md",
      "public/openapi.json"
    ];
    for (const file of docs) {
      const text = readFileSync(file, "utf8");
      assert.ok(text.includes(routeChainSupport.portfolio.note), `${file} is missing the portfolio chain note`);
      assert.ok(text.includes(routeChainSupport.txHistory.note), `${file} is missing the tx-history chain note`);
      assert.ok(text.includes(routeChainSupport.walletReport.note), `${file} is missing the wallet-report chain note`);
      assert.equal(text.includes("facilitator.x402.org"), false, file);
      assert.equal(text.includes("https://x402.org/facilitator"), false, file);
    }

    const openapi = JSON.parse(readFileSync("public/openapi.json", "utf8")) as {
      info?: { contact?: { name?: string; url?: string; email?: string } };
      paths?: Record<
        string,
        {
          get?: {
            description?: string;
            security?: unknown[];
            "x-payment-info"?: { price?: string; asset?: string; network?: string; payTo?: string };
          };
        }
      >;
    };
    assert.equal(openapi.info?.contact?.name, "wallyweb");
    assert.equal(openapi.info?.contact?.url, "https://wallyweb.com");
    assert.equal(openapi.info?.contact?.email, "shawn@wallyweb.com");
    const paidPaths = new Set(["/portfolio", "/tx-history", "/wallet-report"]);
    for (const [path, operations] of Object.entries(openapi.paths ?? {})) {
      const security = operations.get?.security;
      if (paidPaths.has(path)) {
        assert.equal(security, undefined, path);
      } else {
        assert.deepEqual(security, [], path);
      }
    }
    for (const [path, price] of [
      ["/portfolio", "$0.005"],
      ["/tx-history", "$0.005"],
      ["/wallet-report", "$0.02"]
    ] as const) {
      const operation = openapi.paths?.[path]?.get;
      assert.match(operation?.description ?? "", /^Use when an agent needs /);
      assert.equal(operation?.["x-payment-info"]?.price, price);
      assert.equal(operation?.["x-payment-info"]?.asset, "USDC");
      assert.equal(operation?.["x-payment-info"]?.network, "eip155:8453");
      assert.equal(operation?.["x-payment-info"]?.payTo, "0xA7c82E9775A9594c673E3Fde8a42D3D17dE2B957");
    }

    const discovery = (await (await fetch(`${baseUrl}/.well-known/x402.json`)).json()) as {
      description?: string;
      resources?: Array<{ description?: string }>;
    };
    assert.match(discovery.description ?? "", /wallet portfolio on Base/);
    assert.equal(discovery.resources?.length, 3);
    for (const resource of discovery.resources ?? []) {
      assert.match(resource.description ?? "", /^Use when an agent needs /);
    }

    const home = await (await fetch(`${baseUrl}/`)).text();
    const llms = await (await fetch(`${baseUrl}/llms.txt`)).text();
    const llmsFull = await (await fetch(`${baseUrl}/llms-full.txt`)).text();
    const pricing = await (await fetch(`${baseUrl}/pricing`)).text();
    for (const page of [home, llms, llmsFull, pricing]) {
      assert.match(page, new RegExp(`\\$${config.x402PortfolioPriceUsd.replace(".", "\\.")}`));
      assert.match(page, new RegExp(`\\$${config.x402WalletReportPriceUsd.replace(".", "\\.")}`));
      assert.match(page, /Discoverable in the Coinbase x402 Bazaar|Coinbase CDP/);
    }
    assert.match(home, /Discoverable in the Coinbase x402 Bazaar/);
    assert.match(llms, /Discoverable in the Coinbase x402 Bazaar/);
    assert.match(llmsFull, /Discoverable in the Coinbase x402 Bazaar/);
    assert.equal(home.includes(COMPASS_URL), false);
    assert.equal(llms.includes(COMPASS_URL), false);

    process.env.COMPASS_LINK = "true";
    try {
      const compassHome = await (await fetch(`${baseUrl}/`)).text();
      const compassLlms = await (await fetch(`${baseUrl}/llms.txt`)).text();
      const status = (await (await fetch(`${baseUrl}/status`)).json()) as { compass?: { url?: string } };
      assert.match(compassHome, /Related: <a href="https:\/\/compass\.wallyweb\.com"/);
      assert.match(compassLlms, /## Related\n\n- \[x402 Compass\]\(https:\/\/compass\.wallyweb\.com\)/);
      assert.equal(status.compass?.url, COMPASS_URL);
      assert.equal((await (await fetch(`${baseUrl}/llms-full.txt`)).text()).includes(COMPASS_URL), false);
    } finally {
      delete process.env.COMPASS_LINK;
    }
  });

  it("returns JSON for unknown routes and invalid JSON bodies", async () => {
    const missing = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(missing.status, 404);
    const missingBody = (await missing.json()) as { code?: string };
    assert.equal(missingBody.code, "not_found");

    const invalid = await fetch(`${baseUrl}/health`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json"
    });
    assert.equal(invalid.status, 400);
    const invalidBody = (await invalid.json()) as { code?: string };
    assert.equal(invalidBody.code, "invalid_json");
  });

  it("guides POST clients to deterministic GET paid URLs", async () => {
    const response = await fetch(`${baseUrl}/wallet-report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address })
    });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET, HEAD");
    const body = (await response.json()) as { supportedMethod?: string; example?: string };
    assert.equal(body.supportedMethod, "GET");
    assert.match(body.example ?? "", /address=0x/);
  });
});
