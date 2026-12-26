# Regime Dip-Bounce — Hourly Solana Trading Bot

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Fawulana/u-anhtan7d123-hourly-solana-trading-bb48c7e2-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Fawulana/u-anhtan7d123-hourly-solana-trading-bb48c7e2-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic, offline, standard-library-only TypeScript bot for the
`agent-fun/bars-replay/v1` hourly Solana bars replay (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF). It speaks the line protocol directly on
stdin/stdout from a single `main.ts` — no dependencies, no network, no
clock, no randomness — so two runs on the same bars produce
byte-identical replies.

## Strategy

1. **First tradable bar:** deploy 85% equal-weight across the universe.
   No signal exists yet, so the bot does not pretend otherwise; the cash
   buffer funds the first rotation.
2. **Regime exposure (every 12 bars):** the median symbol return and
   breadth over the trailing 12 hours scale total exposure from 15% in a
   broad selloff to 100% in a broad advance. An equity drawdown brake
   (5% / 8%) cuts exposure further.
3. **Contrarian dip-bounce ranking:** symbols are scored by relative
   weakness over 6/12/24h (volatility-normalised) plus a bonus for
   bouncing off a dip below the 24h high. In this universe hourly
   cross-sectional momentum mean-reverts more than it persists, so the
   bot buys washed-out names instead of chasing strength.
4. **Portfolio:** hold the top 4 names, softmax-weighted by score under
   the 25% per-symbol weight cap. Rebalance only when a position drifts
   more than 7% of equity from target, so the 15 bps-a-side costs do not
   eat the edge. Sell proceeds never fund same-reply buys; buys top up
   on later bars from settled cash. A late forced rebalance guarantees
   the minimum trade count.

## Run

```sh
node main.ts   # Node 22.18+; reads hello/batch lines, writes reply lines
```

## License

MIT — see [LICENSE](LICENSE).
