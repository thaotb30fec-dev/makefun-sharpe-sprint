# Steady Scalp — Pump.fun Sharpe Sprint
[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/thaotb30fec-dev/makefun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/thaotb30fec-dev/makefun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A recovery-confirmation scalper built for hourly Sharpe, not raw PnL.

It only buys mature curves (10 min to 8 h old, real SOL 8–90) that fell 20–35%
from their recent high and are seeing strong, broad buying return: at least
0.5 SOL net inflow and 8 buys from 6 distinct wallets over the last 30 slots,
last trade a buy, no single wallet over half the buy flow, creator not sold.

One fixed 0.2 SOL stake per coin, at most 2 entries per coin, 900-slot
cooldown after an exit. Exits: bank half at +35%, hard stop at -8%, full exit
at +80%, trailing stop -10% from the peak once +15% is reached, fade exit on
strong sell flow, and a hard 1200-slot (~8 min) time limit on every position.

Guardrail pacing: the bot keeps its distinct-mint count on pace for 24 mints
over 6 hours with 0.02 SOL probe round trips (at most one probe at a time),
so the 20-mint minimum is met even in a quiet window.

Everything is deterministic: no clock, no randomness, insertion-ordered maps
only. Dev-window backtest (24 h): net -0.078 SOL, 43 trips, 38 coins,
20.9% win rate, max drawdown 1.9%, hourly Sharpe -0.11 — the best of the
strategies tested, but still negative: no tested signal on this window beats
fees and the 2-slot fill latency, so this entry is the least-bleeding
disciplined variant, not a claim of a real edge.
