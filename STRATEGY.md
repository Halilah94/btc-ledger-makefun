# Strategy — "Slow Rider"

## The game

The bot starts with 1 BTC of paper money and answers one 15-minute candle
at a time for ETH, SOL and RAY, each quoted in pBTC per whole unit. Every
trade costs 0.3% and must be at least 20% of total holdings. The score is
**final BTC × (1 − worst drawdown)**, so a strategy that makes 10% but
gives back 10% on the way scores worse than one that makes 5% smoothly.

That scoring rule drives the whole design. Three things matter, in order:

1. **Be invested during uptrends** — that is where the final BTC comes from.
2. **Never suffer a deep drawdown** — the drawdown multiplies the final
   BTC, so a 5% dip costs 5% of the score even if the price recovers.
3. **Trade rarely** — each round trip costs about 0.6% in fees, and fills
   lag one candle behind the signal.

## Rules

Per asset, the bot keeps the closes seen so far and two exponential moving
averages of them: a fast one over 24 closes (6 hours) and a slow one over
96 closes (24 hours).

- **Warm-up.** No trade until the slow average has a full day of closes
  (96 per asset). The first day is spent watching.
- **Enter.** When the fast average is above the slow average and the bot
  holds nothing in that asset, buy **30% of total holdings**. With three
  assets that caps exposure at 90%, leaving a 10% cash cushion.
- **Exit — trailing stop only.** Once in, the bot sells the whole position
  when the close falls **5% below the highest close since entry**. Short
  wiggles in the averages never sell: in testing, exiting on an average
  crossover instead whipsawed the bot in and out of the same move and
  cost more in fees than it saved.
- **Portfolio stop.** The bot also tracks its own total holdings. If they
  fall **3% below their peak**, it sells the asset whose line it is
  answering, and re-arms the stop at the new, lower level. This is the
  backstop for a fast crash that the per-asset trailing stop is too slow
  to catch.

## What the bot knows

The harness sends no balance and no position — only candle lines. So the
bot keeps an exact replica of the ledger: BTC balance, quantities held,
and orders waiting to fill at the next candle's open, with the 0.3% fee
applied exactly as the rules state. Total holdings E is the balance plus
every position at its latest close. Every order is checked against that
replica before it is sent, so an order the harness would reject is never
sent: a buy whose spend exceeds the free BTC, or a sell of a position
that is not there.

## Why these numbers

They were chosen on the kit's practice window (1–4 December 2026, 288
steps) and checked for robustness, not fitted to a single outcome:

- Slower averages (24/96) beat faster ones (12/48, 6/24): fewer trades,
  fewer fees, and they stay out of falling markets instead of buying
  every bounce.
- A 5% trailing stop beat 2–4%: the practice window's normal pullbacks
  are 2–3%, so tighter stops sold the rally; 5% only fires on a real
  reversal.
- Exiting on the trailing stop alone beat exiting on an average crossover
  by about 2% of score on the practice window.

## Practice-window results

Replaying the kit's practice data with the kit's own engine (verified
against `grade-local` on the hold baseline, which scores exactly
1,000,000,000,000 pBTC in both):

| strategy | score | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| Slow Rider (this bot) | **1.0492** | 1.0736 | 2.27% | 3 |
| buy-and-hold, all three | 1.0366 | 1.0520 | 1.46% | 2 |
| kit momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |
| hold (no trades) | 1.0000 | 1.0000 | 0% | 0 |

Stress checks on the same data: first half 0.9833, second half 1.0267,
time-reversed (a falling market) 0.9897. The bot's edge is not the
practice window's rally — it is that it keeps almost all of its score
when the market falls, where buy-and-hold drops to 0.87.

## Determinism

The bot is a pure function of the candles seen: no randomness, no clock,
no network, no environment. Two runs on the same candles give the same
decisions. All money math is BigInt; only the moving averages use
floating point, in a fixed order.
