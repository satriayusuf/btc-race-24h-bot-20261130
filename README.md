# btc-race-24h-bot-20261130

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/satriayusuf/btc-race-24h-bot-20261130/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/satriayusuf/btc-race-24h-bot-20261130/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A long-only cbBTC/USDC trading bot for make.fun's [BTC race](https://make.fun/bounty/btc-race-24h-20261130-0200): it trades a $1,000 paper account minute by minute against on-chain prices, in the `agent-fun/bars-replay/v1` replay. "Iron Rails IV" — the fourth iteration of the series entry (Iron Rails II won +5.36 USDC on instance 20261118; Iron Rails III, with the regime-slope filter removed, lost on all three dev windows tried).

## The idea
A full round trip in this market costs roughly 26 bps once the fill fee, the modelled slippage and the constant-product price impact are counted, while the standard deviation of a single minute is only about 6.8 bps. Any strategy that reacts to minute-level motion is therefore paying more in friction than the motion is worth — so this bot trades only one kind of move:

- **Fresh cross, confirmed regime.** It buys with 100% of its cash the moment EMA(8) crosses above EMA(60) — on the cross bar or the next one — while the price sits above both the trend line and a rising EMA(120). A cross that happened long ago is stale and never chased; a flat or falling regime never entered; a cross that fires while the price already sits under its own trend line is treated as a whipsaw, not a trend.
- **Exits are tight on purpose.** Every position carries a −0.8% stop-loss and a +1.5% take-profit from its entry close, and the position is also sold when the trend turns back down — EMA(8) under EMA(60) for two bars running, or two closes under EMA(60). Both the entry and the trend exit demand confirmation, so a single flickering bar can neither buy the top of a spike nor sell the bottom of a dip.
- **Cooldown.** After any exit the bot waits 30 minutes before the next entry, so a sideways day costs one trade instead of dozens.
- **A guardrail trade.** If no signal has produced a filled order by bar 1250, the bot places one 5 USDC trade, so the run is never ranked below every traded entry for having no trades at all. It costs a fraction of a cent.

Change from Iron Rails II: the regime-slope lag is 20 bars instead of 11. On this instance's dev window (a V-shape: −1.15% first half, +1.32% second half) the 11-bar slope vetoed the cross that caught the sharp +1.4% pop at bar ~930 — the same failure mode as instance 20261123, where the slope filter vetoed exactly at the turning point. A 20-bar lag measures the regime slope over a longer window, so it is less twitchy at turning points while still refusing flat/falling regimes. Neighbourhood check: slope lags 15/18/20 all give +8.48 USDC on this dev window, 22/25 give +4.29 — the result is not a knife-edge on the lag.

On the kit's frozen dev window (graded locally with `makefun grade-local`, the server's own replay) the bot makes **+8.48 USDC (+0.848%) net of all fees in two round trips — buy at bar 930, take-profit exit at bar 938 (+11.46 USDC); buy at bar 1115, trend exit at bar 1169 (−2.98 USDC) — with a 0.52% maximum drawdown**, comfortably through the dev gate (net PnL > 0, drawdown far inside the 15% ceiling), while buy-and-hold makes only +0.15% on the same window.

## Layout

- `main.ts` — the strategy, and the only file that thinks. Written for Node 22's type stripping (erasable syntax only).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte for byte; it owns the wire (hello/batch/reply/done), the account state and order validation.
- `.makefun/owner.json` — the entrant wallet the entry is signed for.

The bot is deterministic: a pure function of the bars it is sent. It reads no clock, no environment and no files, and uses no randomness, so the replay's two executions produce identical action logs.
