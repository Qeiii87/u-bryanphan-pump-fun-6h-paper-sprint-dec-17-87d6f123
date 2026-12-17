# u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Qeiii87/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Qeiii87/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Competition page: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint
(`pumpfun-replay/v2`, ranked by net PnL). It waits for confirmed momentum instead of
sniping launches: a coin a few minutes old, holding a few SOL of real reserve, with
broad net buy inflow over the last few minutes, several distinct buyers, small sell
pressure, and price up moderately near its window high. The first buy is small; the
bot pyramids in equal steps while price and flow hold, up to a fixed stake cap.
Exits are mechanical: stop loss, trailing stop after a run, stagnation exit, and a
hard time limit. If the pace toward the 20-coin round-trip guardrail falls behind,
the entry filter relaxes one notch at probe size.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: it reads the
hello, batch and done lines the harness sends and replies with one orders line per
batch. `vendor/makefun-bot.ts` is the kit's SDK shim, copied as the kit instructs.
No clock, no randomness, no network, no environment reads: two runs on the same
window produce byte-identical action logs.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
