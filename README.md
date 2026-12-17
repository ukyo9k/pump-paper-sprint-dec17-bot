# Vertical Ignition

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/ukyo9k/pump-paper-sprint-dec17-bot/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/ukyo9k/pump-paper-sprint-dec17-bot/reward.svg)

Entry for the [Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
on [make.fun](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123):
a deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(10 SOL paper capital, ranked by net PnL on a frozen future 6-hour window).

## Strategy

Most pump.fun coins bleed to zero, and ordinary momentum entries mostly pay
the ~1.25%-per-side curve fees. Studying the dev window's forward returns,
the one pattern with a positive short-horizon drift was a coin that had
already gone near-vertical: up roughly +90% or more inside ~100 slots on
real buy flow. Those tend to keep travelling briefly before collapsing.

- **Main sleeve** — buys only that vertical-ignition setup (price change,
  buy volume and buy share over a 100-slot lookback; minimum real reserve,
  trade count and distinct buyers; coins created within ~2000 slots only), sized up to 0.3 SOL
  subject to the per-order reserve cap. Exits are quick: -22% hard stop,
  +55% take-profit, an 18% trailing stop once up 35%+, and a 180-slot time
  stop. One entry per coin, ever.
- **Filler sleeve** — the guardrail needs round trips of at least 0.01 SOL
  on at least 20 distinct coins, and ignitions alone may not reach 20 in
  six hours. If completed-plus-open distinct coins fall behind the pace
  needed for ~24, the bot buys tiny 0.025 SOL clips of liquid, still-active
  coins (one at a time, tighter exits) purely to clear the bar cheaply.
- Cash is a position: with no ignition on the tape, the bot does nothing.

Deterministic (no clock, randomness or network), zero dependencies beyond
the vendored make.fun bot shim in `vendor/`. Run by the grader as
`node main.ts`.

Paper money only; no real funds are traded.
