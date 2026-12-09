# Strategy

## Goal

Maximise `final BTC × (1 − worst drawdown)` over 288 fifteen-minute candles
of ETH, SOL and RAY quoted in BTC. The score punishes drawdown as much as it
rewards gains, so the bot is built to be in the market only when the trend is
with it, and to trade rarely: every trade pays 0.3% and fills one candle late.

## What the practice window showed

On the practice window (2026-12-01 to 2026-12-04, replayed locally):

- ETH, SOL and RAY rose +9.5%, +7.1% and +9.9% against BTC while BTC itself
  fell ~11% in USD. Buying and holding all three from the start scores 1.033
  BTC — but with no protection if the final window trends the other way.
- 15-minute returns are slightly mean-reverting (lag-1 autocorrelation about
  −0.13 for ETH and −0.16 for SOL). The kit's momentum baseline, which buys
  every up candle and sells every down candle, makes 440 trades and scores
  0.621 BTC: fee churn plus buying into reversals.
- A slow trend filter keeps almost all of the buy-and-hold gain while adding
  an exit: fast EMA (24 steps, 6h) over slow EMA (96 steps, 24h) of the log
  close, buying 30% of holdings and selling everything when the fast EMA
  crosses back down, scores 1.031 BTC with a 1.82% worst drawdown and only
  11 trades.

## Rules the bot follows

1. **Enter:** fast EMA above slow EMA and close above fast EMA, after a
   96-step warm-up, at most one 30%-of-holdings buy per asset per trend.
   No new buys in the last 8 steps — a late buy cannot earn back its fee
   before the end-of-run liquidation.
2. **Exit:** sell 100% (the whole position) as soon as the fast EMA falls
   below the slow EMA. No trailing stop and no take-profit: on these
   candles tight exits mostly sell into noise and force rebuys higher.
3. **Ledger tracking:** the bot keeps its own BTC balance, positions and
   pending orders, mirroring the replay's fill rules (an order fills at the
   next candle's open, only if that asset has a candle at the next step).
   That is how it knows total holdings when sizing a buy, and whether it
   really holds an asset after a buy that may have been rejected.
4. **Determinism:** no randomness, no clock, no network. The same input
   lines always produce the same answers, so the two grading runs agree.

## What it does not do

It does not predict prices, does not use high/low or volume (volume is
always 0 in this data), and does not trade BTC itself. It accepts that it
will be late into a rally (the slow EMA needs a day of trend) in exchange
for staying out of sustained downtrends, which is where the drawdown
penalty is earned.
