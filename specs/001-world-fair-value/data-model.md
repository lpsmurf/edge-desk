# Data model: World fair-value scanner

All prices and probabilities are numbers in [0, 1] (outcome tokens pay 1 CASH). USD amounts are numbers.
Timestamps are ISO-8601 UTC strings.

## Input
A single observed value. `{ value: number, source: "world" | "phoenix" | "bookmaker" | "model", fetchedAt: string, label: string }`

## Market
- `ticker` (e.g. `WXBTC60M-26DEC021900-60`), `seriesTicker`, `variant`: `"updown" | "match"`
- `asset` (Up/Down: `BTC`…), `windowMinutes`, `openTime`, `closeTime`
- `openPriceUsd`: number | null (null until published)
- `outcomes`: `{ name: string, mint: string }[]` (Up/Down: YES, NO)
- `status`: `"active" | "closed" | "resolved"`

## Quote
`{ mint, bid: number | null, ask: number | null, bidSize, askSize, source: "world", fetchedAt }`

## FairValue
`{ marketTicker, method: "updown-lognormal-twap" | "devig-proportional", probabilities: Record<outcomeName, number>, inputs: Input[] }`

## FeeBreakdown (per contract)
`{ worldProtocol: number, worldPlatform: number, slippage: number, total: number, unverified: string[] }`

## Idea
- `id` (`{ticker}:{outcome}:buy`), `marketTicker`, `outcome`, `side`: `"buy"`
- `price` (ask), `fairProbability`, `grossEdge`, `fees: FeeBreakdown`, `netEdge`
- `suggestedStakeCash`, `kellyFraction`
- `actionable: boolean`, `reason`: `"ok" | "stale-input" | "no-open-price" | "too-close-to-expiry" | "no-ask" | "below-threshold" | "no-reference"`
- `inputs: Input[]`, `createdAt`

Validation: `0 ≤ price, fairProbability ≤ 1`; `netEdge = grossEdge − fees.total`; `actionable ⇒ reason = "ok"`.
JSON Schema: [contracts/idea.schema.json](contracts/idea.schema.json).
