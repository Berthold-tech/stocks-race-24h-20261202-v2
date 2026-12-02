# DualSleeve v2 — tokenized-stock 24h race bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Berthold-tech/stocks-race-24h-20261202-v2/rank.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Berthold-tech/stocks-race-24h-20261202-v2/reward.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=makefun)

A bot that trades the tokenized stocks NVDAx, QQQx, SPYx and TSLAx minute by
minute on 1-minute on-chain prices, starting from 1,000 USDC, for the
make.fun bounty "Race a tokenized stock trading bot live for 24 hours"
(`stocks-race-24h-20261202-0400`).

## Strategy

Two sleeves per symbol, one position slot shared between them:

- **Trend sleeve** — one $50 probe on the first scored bar, a 100 bps
  trailing stop, and a single $400 re-entry on a new 30-bar high (max 2
  entries per symbol). Entries are gated on the symbol's 240-bar return
  being positive, so the sleeve cannot chase dead-cat bounces in a falling
  market.
- **Dip sleeve** — buy $100 when the close falls 75 bps below the trailing
  60-bar high ($25 when the 240-bar return is negative), sell at +100 bps
  or stop at −60 bps, max 6 entries per symbol. NVDA's 1-minute noise
  oscillates ~13 swings ≥ 100 bps a day; QQQ/SPY barely move.

Long-only, deterministic, no network, no clock, no environment. Two runs on
the same bars produce byte-identical replies.

## Dev grade (competition kit, grade-local)

- Net PnL **+$17.398258**, 24 trades, max drawdown 0.74%, win rate 62.5%
- 90% bootstrap interval **+$0.78 to +$34.34** (whole interval above zero)
- Per symbol: NVDAX +$15.69, TSLAX +$1.48, QQQX +$0.27, SPYX −$0.04
- Determinism: grade-local L1 reproduced (two runs, byte-identical action logs)
- Robustness (same-day transformed windows): mirrored drift −$10.54,
  second half (down) −$9.84 — strictly better than v1 (+$10.57 / −$13.65 /
  −$11.41) on every window tested.

## Files

- `main.ts` — the bot (Node 22, `vendor/makefun-bars.ts` SDK shim)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim
- `.makefun/owner.json` — payout wallet

## License

0BSD — see `LICENSE`.
