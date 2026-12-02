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
- `dataMode`: `"live" | "fixture"` (required) — `fixture` ideas use hand-built World data, are never actionable, but still carry computed numbers
- `actionable: boolean`, `reason`: `"ok" | "market-closed" | "fixture-data" | "stale-input" | "no-open-price" | "too-close-to-expiry" | "no-ask" | "no-reference" | "unverified-fees" | "below-threshold"`
- Reason precedence (first match wins): market-closed (status closed/resolved) > fixture-data >
  no-open-price > too-close-to-expiry > no-ask > stale-input > no-reference > unverified-fees >
  below-threshold > ok
- `unverified-fees`: if `fees.unverified` is non-empty the idea is not actionable (grossEdge/netEdge still shown).
  Until the World protocol fee is confirmed from a live `/order` quote, nothing is actionable unless the operator
  passes an explicit `protocolFeePerContract` (0 is allowed, as an explicit choice).
- `inputs: Input[]`, `createdAt`

Validation: `0 ≤ price, fairProbability ≤ 1` when not null; `netEdge = grossEdge − fees.total` when not null; `actionable ⇒ reason = "ok"`.
Up/Down σ input: only closed (final) 1-minute candles with start time `t`; the last `volLookback` (default 120) are
used. No fair value (→ `no-reference`) if the newest closed candle ended more than 120 s before now, the series has any
gap ≠ 60 s, or fewer than 3 closes. The σ Input's `fetchedAt` is the end time of the newest closed candle.

Scan `--json` output is an envelope `{ dataMode, generatedAt, notes: string[], ideas: Idea[] }`.
JSON Schema: [contracts/idea.schema.json](contracts/idea.schema.json).
