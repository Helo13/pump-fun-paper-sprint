# Pump.fun 6h Paper Sprint — reserve-crossing momentum bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Helo13/pump-fun-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Helo13/pump-fun-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money, a 6-hour pump.fun bonding-curve
replay, ranked by net PnL. No real funds are traded.

## Strategy

**Reserve-crossing momentum.** A young curve whose real SOL reserve crosses
40 SOL — about halfway to graduation — within its first 500 slots is in an
attention cascade. The bot:

- buys that first crossing only, with a tight 1% slippage cap, so a cascade
  that already ran away during the two-slot latency is refused, not chased;
- pyramids fast — one clip per batch while the price holds at or above the
  last clip — up to 3.5 SOL per coin, always inside the 1%-of-reserve
  per-reply cap and a 3.5 SOL total exposure cap;
- exits whole on a +200% take-profit, an 18% stop-loss, a 40% trailing stop
  (armed at +15%), or after 600 slots, whichever comes first;
- tops up the 20-coin round-trip guardrail with tiny 0.02 SOL probe round
  trips on liquid curves if the coin count lags its pace.

Parameters were chosen on the kit's dev window split into 6-hour quarters
(the final is a fresh 6 hours), preferring flat regions over single best
cells, and checked on overlapping 6-hour windows, several failed-transaction
draws, and doubled fees.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`, Node 22+).
- `strategy.ts` — the strategy; `DEFAULT_PARAMS` are the shipped settings.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte for byte.

## Run

The bot speaks the replay protocol on stdin/stdout (one JSON line per batch):

```sh
node main.ts
```

It is deterministic: no clock, no randomness, no network, no I/O beyond the
protocol stream, so two executions produce byte-identical action logs.
