# Proven-Flow Momentum — Pump.fun 6h Paper Replay Bot

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/riniprinces/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/riniprinces/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, max 5 open positions, buys capped at 1% of a coin's
real SOL reserve per batch).

## Strategy

Selective momentum with fast turnover:

- **Entries** only on coins with proven demand: a real reserve large enough
  to size into, several unique buyers in the recent window, buy volume
  clearly dominating sell volume, price rising over recent trades but not
  parabolic and not already extended far above its launch price.
- **Sizing** starts around 0.06–0.12 SOL scaled by signal strength and the
  per-batch cap, with one pyramid add on confirmation (+15% with continued
  buy dominance), capped per coin.
- **Exits** are mechanical: hard stop, partial take-profit, trailing stop
  off the peak, immediate exit on a sell-flow flip, and time/staleness stops
  so dead positions recycle into fresh candidates.
- **Guardrail pace**: if completed round trips fall behind the rate needed
  for the 20-distinct-mint minimum, entry thresholds loosen in steps.
- Pending/rejected/failed orders are handled explicitly so state never
  double-buys a mint or corrupts position metadata. No clock, environment,
  or `Math.random` — the bot is fully deterministic.

## Run

Requires Node 22.18+ (type stripping). Zero dependencies; the make.fun bot
shim is vendored at `vendor/makefun-bot.ts`.

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
