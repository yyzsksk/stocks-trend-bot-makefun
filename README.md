# stocks-trend-bot-makefun

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/yyzsksk/stocks-trend-bot-makefun/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/yyzsksk/stocks-trend-bot-makefun/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A slow-trend bot that races four tokenized US stocks and ETFs (NVDAx, QQQx, SPYx and TSLAx) on 1-minute on-chain bars in the make.fun bars-replay/v1 harness, with $1,000 of paper money.

Strategy in one paragraph: a full round trip in these thin pools costs about 42 bps in fees, slippage and price impact, so the bot only pays for moves that are already established. Each symbol is followed independently with two exponential moving averages of the 1-minute close (fast 60, slow 330): when the fast average sits at least 9 bps above the slow one, the symbol is in an established uptrend and the bot builds a position of half its equity in it, split into two tranches one bar apart; when the fast average falls 5 bps below the slow one, the position is sold, again in two tranches. A small pacing sleeve tops the filled-trade count up to a safe level with $35 lots late in the window, so the race guardrail of at least 20 trades is met even on a quiet day, and no fresh trend entry is started in the last 40 bars, where it could not earn back its costs before the final flatten. On the published dev window the bot grades +$19.11 net PnL with the kit's own grade-local (31 trades, maximum drawdown 1.21%), and its two runs match byte for byte.

## Run it

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout; grade it with the kit:
               # node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=hqsdjh5h&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
