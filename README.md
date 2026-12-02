[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/cashonly1nly/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/cashonly1nly/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Stocks Race 24h — Dip-Buying Bot

A long-only mean-reversion bot for the make.fun stocks race. It trades the four
tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars, starting
from $1,000 paper USDC, through the `agent-fun/bars-replay/v1` protocol
(`main.ts`, Node 22, stdlib only; the wire shim is vendored byte-for-byte from
the kit SDK at `vendor/makefun-bars.ts`).

## Strategy

Two-tier dip buying, one position per asset, with a single pyramid add:

- **Indicators** per asset on closes: EMA(20), EMA(60), ATR(14) (computed for
  the record; the entry thresholds are absolute fractions, retuned for this
  window's low volatility, so ATR does not gate), RSI(7) Wilder. No trades
  before 61 bars of warm-up per symbol.
- **Tier 1 — shallow dip, uptrend only:** 10-bar return ≤ −0.30%, EMA(20) >
  EMA(60), RSI(7) ≤ 70. $200 notional, stop-loss 2.00%, take-profit 4.00%,
  120-bar time stop.
- **Tier 2 — deep dip, any trend:** 60-bar return ≤ −0.80%, RSI(7) ≤ 70.
  $400 notional, stop-loss 3.00%, take-profit 6.00%, 480-bar time stop. A deep
  dip outranks a shallow one.
- **Pyramid:** one $150 add per position, when it is ≥ 0.30% underwater and a
  fresh dip signal fires on that asset.
- **Exits** (checked every bar on the asset's own close, tightest stop wins):
  stop-loss; breakeven — once +0.50%, the stop moves to +0.05%; trailing —
  once +1.00%, the stop trails 1.00% below the peak; take-profit; time stop.
  No trend exit (it was the biggest loser in the sibling BTC-race sweep).
- **Guards:** malformed bars (non-finite/non-positive prices, high < low,
  close outside [low, high]) are skipped without touching state; a 5%
  peak-equity circuit breaker latches off new entries for the rest of the
  window (open positions are still managed by the exits).
- **Orders:** at most 1 order per asset per reply; a sell always empties the
  full position; `max_slippage_bps` 50 on every order; deterministic client
  ids (`b1`, `s2`, …); buys are sized against current equity so a position
  never exceeds the 50%-of-equity cap. Empty reply when there is no signal.

Why these numbers: the dev window (2026-12-01 04:00 – 2026-12-02 04:00 UTC)
is a low-volatility stocks day — 1-minute closes move only ~0.01–0.09% —
so the dip thresholds and stops are far tighter than a crypto race's. The
window rallies in the morning (NVDA +3.5% in hours 6–9) and then bleeds
slowly, so the edge is buying the intraday dips of the rally and the
pullbacks inside it, while the EMA gate keeps tier 1 out of the afternoon
bleed. Parameters were swept in a local replay simulator (dip thresholds,
TP/SL, time stops, notionals, pyramid) and the winner was verified with the
kit's `grade-local`. A full round trip costs ~42 bps in fees, slippage and
impact, so every trade has to catch a move larger than that.

## Dev-window result (kit `grade-local`, `--driver process`)

- **Net PnL: +12.003719 USDC** (return +1.20%, 90% interval 2.41 – 22.52 USDC)
- **Trades: 26** over 4 symbols, win rate 30.0%, 0 rejected orders
- **Max drawdown: 1.64%** (guardrail ≤ 25%)
- **Fees: 6.891960 USDC; net PnL at 2x fees: +5.134390 USDC** (still positive)
- **Guardrails met** (≥ 20 trades, drawdown ok)
- Buy-and-hold baseline on the same window: +1.959454 USDC, 4 trades,
  guardrails NOT met — this bot beats it ~6x on net PnL and meets the bar.
- **Determinism:** two `grade-local` runs give identical
  `action_log_sha256 ed77dc6a9258250bab3323746bcbdded92343cc63fd786a7b51997727e456c17`
  and identical `result_sha256`; each grade's internal L1 regrade also
  reproduced byte for byte.

Note: Docker is not installed on the build machine, so local grading used
`--driver process` (the CLI's own suggestion for a node22 bot); the server
grades in its docker sandbox.
