import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { createWalletLensCdpFacilitatorClient } from "./cdp-facilitator.js";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import type { RoutesConfig } from "@x402/core/server";
import type { Network, SupportedResponse } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import type { RequestHandler, Response } from "express";
import { config } from "./config.js";
import {
  FACILITATOR_RETRY_AFTER_SECONDS,
  PAID_FACILITATOR_TIMEOUT_MS,
  ResilientFacilitator,
  SUPPORTED_REFRESH_TIMEOUT_MS
} from "./supported-cache.js";
import {
  portfolioExample,
  portfolioInputSchema,
  portfolioOutputSchema,
  txHistoryExample,
  txHistoryInputSchema,
  txHistoryOutputSchema,
  walletReportExample,
  walletReportInputSchema,
  walletReportOutputSchema
} from "./schemas.js";

const portfolioPrice = config.x402PortfolioPriceUsd;
const txHistoryPrice = config.x402TxHistoryPriceUsd;
const walletReportPrice = config.x402WalletReportPriceUsd;

// CDP's x402V2PaymentPayload.resource.description is Description, maxLength 500
// (JavaScript characters, not bytes). Clients echo this string into verify and
// settle, and 501 characters fails the whole payload. Stay under 450 so a
// longer configured price cannot cross the limit. Field-level input and output
// detail stays in the Bazaar schemas, OpenAPI, and llms.txt.
export const CDP_RESOURCE_DESCRIPTION_MAX = 450;

// ResourceInfoSchema allows at most 5 tags. These five cover wallet portfolio,
// transfer history, and Robinhood Stock Token queries. balances, tx-history,
// base, and evm stay in the description because a sixth tag is dropped.
const bazaarTags = ["wallet", "portfolio", "transfers", "robinhood", "stock-tokens"];

const portfolioDescription =
  `Use when an agent needs a wallet portfolio on Base, Ethereum, Optimism, Arbitrum, Polygon, or Robinhood Chain, including Robinhood Stock Tokens and balances. $${portfolioPrice} USDC per call (eip155:8453). For a wallet report with transfer history on Base, call GET /wallet-report.`;

const txHistoryDescription =
  `Use when an agent needs transfer history on Base, Ethereum, Optimism, Arbitrum, Polygon, or Robinhood Chain, with direction and counterparty. $${txHistoryPrice} USDC per call (eip155:8453). Does not price Robinhood Stock Tokens. For a wallet portfolio on Base in one wallet report, call GET /wallet-report.`;

const walletReportDescription =
  `Use when an agent needs a wallet report: a wallet portfolio on Base plus transfer history on Base, including Robinhood Stock Tokens, across Base, Ethereum, Optimism, Arbitrum, Polygon, and Robinhood Chain. $${walletReportPrice} USDC per call (eip155:8453).`;

export const paymentRouteConfig = {
  "GET /portfolio": paidRoute("/portfolio", portfolioPrice, portfolioDescription, {
    input: {
      address: "0xfac1d7dC76bE90C5Cadd5B022af7838dd8190F16",
      chains: "robinhood"
    },
    inputSchema: portfolioInputSchema,
    output: {
      example: portfolioExample,
      schema: portfolioOutputSchema
    }
  }),
  "GET /tx-history": paidRoute("/tx-history", txHistoryPrice, txHistoryDescription, {
    input: {
      address: "0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea",
      chains: "base",
      limit: 20,
      days: 30,
      category: "all"
    },
    inputSchema: txHistoryInputSchema,
    output: {
      example: txHistoryExample,
      schema: txHistoryOutputSchema
    }
  }),
  "GET /wallet-report": paidRoute("/wallet-report", walletReportPrice, walletReportDescription, {
    input: {
      address: "0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea",
      chains: "base",
      limit: 20,
      days: 30,
      category: "all"
    },
    inputSchema: walletReportInputSchema,
    output: {
      example: walletReportExample,
      schema: walletReportOutputSchema
    }
  })
} satisfies RoutesConfig;

export const paymentRoutes = paymentRouteConfig;

export function createPaymentMiddleware(facilitator?: FacilitatorClient): RequestHandler | null {
  if (config.x402DevBypass) return null;

  if (!config.payTo) {
    throw new Error("MY_WALLET_ADDRESS is required when X402_DEV_BYPASS is false");
  }

  const client = facilitator ?? createFacilitatorClient();
  const resourceServer = new x402ResourceServer(client)
    .register(config.x402Network as Network, new ExactEvmScheme())
    .registerExtension(bazaarResourceServerExtension);

  return rewriteFacilitatorOutage(
    paymentMiddleware(paymentRoutes, resourceServer, {
      appName: "WalletLens API",
      testnet: config.x402Network !== "eip155:8453"
    })
  );
}

function paidRoute(
  path: string,
  priceUsd: string,
  description: string,
  discovery: Parameters<typeof declareDiscoveryExtension>[0]
) {
  if (description.length > CDP_RESOURCE_DESCRIPTION_MAX) {
    throw new Error(
      `${path} resource.description is ${description.length} characters. CDP rejects verify and settle when it exceeds 500; keep it at or below ${CDP_RESOURCE_DESCRIPTION_MAX}.`
    );
  }

  return {
    accepts: {
      scheme: "exact" as const,
      price: `$${priceUsd}`,
      network: config.x402Network as Network,
      payTo: config.payTo ?? "0x0000000000000000000000000000000000000000",
      maxTimeoutSeconds: 120
    },
    resource: `${config.publicBaseUrl}${path}`,
    description,
    mimeType: "application/json" as const,
    serviceName: "walletLens",
    tags: bazaarTags,
    extensions: {
      ...declareDiscoveryExtension(discovery)
    }
  };
}

function createFacilitatorClient() {
  const network = config.x402Network as Network;
  if (!process.env.NODE_TEST_CONTEXT && !config.usesCdpFacilitator) {
    console.warn(
      `WalletLens facilitator ${config.x402FacilitatorUrl} is not the Coinbase CDP facilitator. ` +
        "Settlements on this URL are not indexed in the x402 Bazaar."
    );
  }
  const inner = createInnerFacilitator();
  const supported = createInnerFacilitator();
  return new ResilientFacilitator(inner, () => supported.getSupported(), network, {
    paidTimeoutMs: PAID_FACILITATOR_TIMEOUT_MS,
    supportedTimeoutMs: SUPPORTED_REFRESH_TIMEOUT_MS
  });
}

function createInnerFacilitator() {
  // Avoid calling CDP /supported from unit tests. Production never sets this.
  if (process.env.NODE_TEST_CONTEXT) return new StaticTestFacilitator();

  if (config.usesCdpFacilitator) {
    return createWalletLensCdpFacilitatorClient({
      apiKeyId: config.cdpApiKeyId,
      apiKeySecret: config.cdpApiKeySecret,
      baseUrl: config.x402FacilitatorUrl
    });
  }

  return new HTTPFacilitatorClient({ url: config.x402FacilitatorUrl });
}

/**
 * `@x402/express` turns a facilitator timeout into 502 `{ error: message }`
 * inside the payment middleware, before WalletLens's error handler runs.
 * Paid verify and settle still call the facilitator, but a timeout becomes 503.
 */
function rewriteFacilitatorOutage(handler: RequestHandler): RequestHandler {
  return (req, res, next) => {
    const sendJson = res.json.bind(res);
    res.json = ((body?: unknown) => {
      if (res.statusCode === 502 && isFacilitatorOutage(body)) {
        res.status(503);
        res.setHeader("Retry-After", String(FACILITATOR_RETRY_AFTER_SECONDS));
        return sendJson({
          error: "Payment facilitator unavailable",
          message: "WalletLens could not reach the Coinbase CDP x402 facilitator. Retry shortly.",
          code: "facilitator_unavailable"
        });
      }
      return sendJson(body);
    }) as Response["json"];
    return handler(req, res, next);
  };
}

function isFacilitatorOutage(body: unknown) {
  if (!body || typeof body !== "object") return false;
  const error = (body as { error?: unknown }).error;
  return typeof error === "string" && /facilitator/i.test(error);
}

class StaticTestFacilitator extends HTTPFacilitatorClient {
  constructor() {
    super({ url: config.x402FacilitatorUrl });
  }

  override getSupported(): Promise<SupportedResponse> {
    return Promise.resolve({
      kinds: [
        {
          x402Version: 2,
          scheme: "exact",
          network: config.x402Network as Network
        }
      ],
      extensions: [],
      signers: {}
    });
  }
}
