# Data model: World fair-value scanner

All prices and probabilities are numbers in [0, 1] (outcome tokens pay 1 CASH). USD amounts are numbers.
Timestamps are ISO-8601 UTC strings.

## Input
A single observed value. `{ value: number, source: "world" | "phoenix" | "bookmaker" | "model", fetchedAt: string, label: string, static?: true }`

`static: true` marks a value that cannot change once published (e.g. the World Up/Down open price). It keeps its
source and timestamp but is skipped by the staleness check; only live inputs (Phoenix mark, World quotes,
bookmaker odds) can make an idea stale.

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
- `price` (ask): number | null — null when the outcome has no ask
- `fairProbability`: number | null — null when there is no fair value for the outcome
- `grossEdge`, `netEdge`: number | null — null when either `price` or `fairProbability` is null
- `fees: FeeBreakdown` — always present; computed at `price` (at 0 when there is no ask, i.e. only the per-contract
  protocol fee and slippage)
- `suggestedStakeCash`; `kellyFraction` = share of bankroll actually staked (`suggestedStakeCash / bankroll`,
  after the Kelly multiplier and caps), not the Kelly multiplier itself; both 0 unless actionable
- `actionable: boolean`, `reason`: `"ok" | "market-closed" | "stale-input" | "no-open-price" | "too-close-to-expiry" | "no-ask" | "below-threshold" | "no-reference"`
- Reason precedence (first match wins): market-closed (status closed/resolved) > no-open-price >
  too-close-to-expiry > no-ask > stale-input > no-reference > below-threshold > ok
- `inputs: Input[]`, `createdAt`

Validation: `0 ≤ price, fairProbability ≤ 1` when not null; `netEdge = grossEdge − fees.total` when not null; `actionable ⇒ reason = "ok"`.
JSON Schema: [contracts/idea.schema.json](contracts/idea.schema.json).
