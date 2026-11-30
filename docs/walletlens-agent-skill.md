# WalletLens Agent Skill

Use this skill when an agent needs EVM wallet intelligence, a normalized portfolio snapshot, a bundled wallet report, or enriched transaction history and can make x402 payments over HTTP.

## Service

- Name: WalletLens API
- Base URL: `https://walletlens.wallyweb.com`
- Paid endpoints: `GET /portfolio`, `GET /tx-history`, `GET /wallet-report`
- Agent discovery: `GET /discover`
- Seed wallets: `GET /wallets-to-try`
- Intent helpers: `GET /ask?q=...`, `GET /analyze?address=...&chains=...`
- Free previews: `GET /preview` and `GET /preview/robinhood`
- Free response samples: `GET /examples/portfolio`, `GET /examples/tx-history`, `GET /examples/wallet-report`
- Status/resource index: `GET /status`
- Discovery: `GET /.well-known/x402.json` or `GET /.well-known/x402`
- OpenAPI: `GET /openapi.json`
- Examples: `GET /examples?format=json`
- Published MCP package: `@shawnwollenberg/walletlens-mcp@0.1.2`
- Official MCP Registry name: `io.github.shawnwollenberg/walletlens`
- MCP install/run: `npx --yes @shawnwollenberg/walletlens-mcp@0.1.2`
- Payment protocol: x402
- Payment network: Base mainnet, `eip155:8453`
- Facilitator: Coinbase CDP
- `GET /portfolio`: Use when an agent needs a wallet portfolio on Base, Ethereum, Optimism, Arbitrum, Polygon, or Robinhood Chain, including Robinhood Stock Tokens and balances. `$0.005` USDC per call. For a wallet report with transfer history on Base, call `/wallet-report`.
- `GET /tx-history`: Use when an agent needs transfer history on Base, Ethereum, Optimism, Arbitrum, Polygon, or Robinhood Chain. `$0.005` USDC per call. Does not price Robinhood Stock Tokens. For a wallet portfolio on Base in one wallet report, call `/wallet-report`.
- `GET /wallet-report`: Use when an agent needs a wallet report: a wallet portfolio on Base plus transfer history on Base, including Robinhood Stock Tokens, across Base, Ethereum, Optimism, Arbitrum, Polygon, and Robinhood Chain. `$0.02` USDC per call.

## MCP Setup

Run the published stdio server from an MCP-compatible client:

```json
{
  "mcpServers": {
    "walletlens": {
      "command": "npx",
      "args": ["--yes", "@shawnwollenberg/walletlens-mcp@0.1.2"],
      "env": {
        "WALLETLENS_X402_PRIVATE_KEY": "0xYOUR_DEDICATED_AGENT_PRIVATE_KEY",
        "WALLETLENS_MAX_PAYMENT_USDC": "0.02",
        "WALLETLENS_EXPECTED_PAY_TO": "0xA7c82E9775A9594c673E3Fde8a42D3D17dE2B957"
      }
    }
  }
}
```

The three free MCP tools work without a private key. Paid tools sign locally
with the configured dedicated agent wallet and make at most one payment attempt
per invocation. The package rejects non-exact schemes, non-Base networks,
non-USDC assets, unexpected resources or recipients, and amounts above the
configured limit.

## When To Use

Use WalletLens when the user asks for:

- Wallet portfolio balances
- Token holdings for an EVM address
- Multi-chain wallet snapshots
- Bundled wallet reports with holdings and recent activity
- Enriched transaction history
- Base wallet lookup
- USDC transfer history
- Recent wallet activity summaries
- Agent-readable portfolio JSON

Do not use WalletLens for:

- Non-EVM wallets
- Solana wallets, until Solana support is explicitly added
- Historical PnL or tax reporting
- Trading execution

## Request

Before paying, inspect the free cached live preview:

```text
GET https://walletlens.wallyweb.com/discover
GET https://walletlens.wallyweb.com/wallets-to-try
GET https://walletlens.wallyweb.com/ask?q=analyze wallet <evmAddress> on base
GET https://walletlens.wallyweb.com/analyze?address=<evmAddress>&chains=<chains>
GET https://walletlens.wallyweb.com/quote?address=<evmAddress>&chains=<chains>
GET https://walletlens.wallyweb.com/preview
GET https://walletlens.wallyweb.com/preview/robinhood
```

Use `/discover` to find capabilities and examples. Use `/wallets-to-try` to get seeded wallet addresses with direct helper and paid report URLs. Use `/ask` or `/analyze` to convert wallet-analysis intent into the recommended paid URL. Use `/quote` to validate the address and inspect price before payment. Use `/examples/wallet-report`, `/examples/tx-history`, and `/examples/portfolio` to inspect paid response shapes without payment. Use the paid endpoint when live data for an arbitrary wallet or full output is needed.

```text
GET https://walletlens.wallyweb.com/portfolio?address=<evmAddress>&chains=<chains>
GET https://walletlens.wallyweb.com/tx-history?address=<evmAddress>&chains=<chains>&limit=<limit>
GET https://walletlens.wallyweb.com/wallet-report?address=<evmAddress>&chains=<chains>&limit=<limit>
```

Required query params:

- `address`: EVM address, `0x` plus 40 hex characters

Optional query params:

- `chains`: comma-separated list. Defaults to `base,ethereum`.
- For `tx-history` and `wallet-report`: `limit`, `days`, and `category` are also accepted.

Supported chains:

Every paid route and the free helpers accept `base`, `ethereum`, `optimism`, `arbitrum`, `polygon`, and `robinhood`. Aliases: `eth`, `robinhood-chain`, `rh`. Default: `base,ethereum`.

- `GET /portfolio`: Token balances on base, ethereum, optimism, arbitrum, polygon, and robinhood. Canonical Robinhood Stock Token prices, bid/ask, multiplier, and trading-halt status when chains includes robinhood. recentActivity excludes Robinhood Chain.
- `GET /tx-history`: Transfer history on base, ethereum, optimism, arbitrum, polygon, and robinhood. Internal transfer traces are unavailable on robinhood. Transaction USD values are null. This route does not price Robinhood Stock Tokens.
- `GET /wallet-report`: Portfolio and transfer history on base, ethereum, optimism, arbitrum, polygon, and robinhood. Stock Token pricing when chains includes robinhood. recentActivity excludes Robinhood Chain. Internal traces are unavailable on robinhood.
- Helpers: The free /ask, /analyze, and /quote helpers accept the same six slugs and only build paid URLs.

For `chains=robinhood`, portfolio and wallet-report responses identify canonical Robinhood Stock Tokens, include Robinhood bid/ask and corporate-action multiplier metadata, calculate a multiplier-adjusted midpoint USD value, and surface trading halts. `/portfolio` and `/tx-history` are `$0.005` Base USDC. `/wallet-report` is `$0.02` Base USDC.

## x402 Flow

1. Make the portfolio, transaction history, or wallet report request.
2. If the response is HTTP `402`, read the `payment-required` response header.
3. Use an x402-capable client wallet to create the payment payload.
4. Retry the exact same request with the x402 payment header.
5. Parse the JSON response.

Unpaid test:

```bash
curl "https://walletlens.wallyweb.com/quote?address=0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea&chains=base"
curl https://walletlens.wallyweb.com/discover
curl "https://walletlens.wallyweb.com/wallets-to-try?format=json"
curl "https://walletlens.wallyweb.com/ask?q=analyze%20wallet%200x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea%20on%20base"
curl "https://walletlens.wallyweb.com/analyze?address=0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea&chains=base"
curl https://walletlens.wallyweb.com/examples/wallet-report
curl -i "https://walletlens.wallyweb.com/portfolio?address=0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045&chains=base,ethereum"
curl -i "https://walletlens.wallyweb.com/tx-history?address=0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea&chains=base&limit=20"
curl -i "https://walletlens.wallyweb.com/wallet-report?address=0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea&chains=base&limit=20"
curl -i "https://walletlens.wallyweb.com/wallet-report?address=0xfac1d7dC76bE90C5Cadd5B022af7838dd8190F16&chains=robinhood&limit=20"
```

## Response Shape

The paid response contains:

- `address`
- `timestamp`
- `chains`
- `summary`
- `tokens`
- `positions`
- `recentActivity`
- `provider`

Token objects contain:

- `chain`
- `chainId`
- `contract`
- `symbol`
- `name`
- `decimals`
- `logo`
- `rawBalance`
- `balance`
- `priceUsd`
- `valueUsd`

Summary contains:

- `totalValueUsd`
- `pricedTokenCount`
- `unpricedTokenCount`
- `tokenCount`
- `stablecoinValueUsd`
- `chains`
- `topHoldings`
- `warnings`

TxLens transaction history contains:

- `summary.transactionCount`
- direction counts
- action counts
- per-chain counts
- normalized `transactions`
- `pagination.pageKeys`

Wallet report contains:

- `summary.totalValueUsd`
- `summary.topHoldings`
- `summary.transactionCount`
- `summary.transactionDirections`
- `summary.transactionActions`
- full `portfolio`
- full `txHistory`

Transaction objects contain:

- `chain`
- `chainId`
- `hash`
- `timestamp`
- `from`
- `to`
- `counterparty`
- `direction`
- `category`
- `type`
- `protocol`
- `asset`
- `value`
- `decoded`
- `labels`
- `riskFlags`

## Error Handling

- HTTP `400`: invalid address or unsupported chain
- HTTP `402`: payment required
- HTTP `500`: internal server error
- HTTP `502`: upstream provider error

For HTTP `402`, do not treat the response as a hard failure. It is the expected x402 payment negotiation step.

## Example User-Facing Summary

After a successful paid request, summarize:

- Total visible token count
- Chains included
- Largest token values when `valueUsd` is available
- Any missing pricing data
- Recent activity count

Avoid overstating completeness. WalletLens depends on provider coverage and currently focuses on EVM chains.
