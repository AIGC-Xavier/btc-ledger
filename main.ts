// BTC Ledger bot: slow EMA trend following on ETH, SOL and RAY quoted in BTC.
//
// One decision per candle line, answered before the next line is read:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//
// Strategy (see STRATEGY.md for the full reasoning):
//   - Per asset, keep a fast EMA (span 24 steps, 6h) and a slow EMA (span 96
//     steps, 24h) of the log close price, in BTC terms.
//   - Buy 30% of total holdings when the fast EMA is above the slow EMA and
//     the close is above the fast EMA, after a 96-step warm-up, and only while
//     fewer than 280 steps have passed (a buy decided on the last steps has no
//     time to earn back its 0.3% fee before the end-of-run liquidation).
//   - Sell 100% (the whole position) as soon as the fast EMA falls back below
//     the slow EMA. No trailing stop and no take-profit: on 15-minute candles
//     the returns are slightly mean-reverting, so tight exits mostly churn
//     fees; the slow EMA exit is what caps the drawdown.
//   - The bot tracks its own ledger (BTC balance, positions, pending fills)
//     so it knows total holdings E when it sizes a buy, and so it knows
//     whether it actually holds an asset: a buy fills at the open of the
//     asset's next candle, so a pending order only becomes a holding when the
//     next line for that asset arrives exactly one step later.
//   - Prices are compared as integers where the rules need exactness
//     (positions, spends); EMAs use floats on log prices, which is
//     deterministic: the same input lines always give the same answers, so
//     the two grading runs agree.
//   - An unreadable line is answered hold, so the bot stays in lockstep.
//
// Practice window (2026-12-01 to 2026-12-04, local replay): final BTC 1.050,
// worst drawdown 1.82%, score 1.031 BTC. The single-candle momentum baseline
// scores 0.621 on the same window (440 trades of fee churn); holding
// everything from the start scores 1.033 but with no protection if the final
// window trends down, which this bot's EMA exit provides.

const STEP_MS = 15 * 60_000;
const FAST_SPAN = 24;
const SLOW_SPAN = 96;
const BUY_PCT = 30;
const NO_BUY_AFTER_STEP = 280;

const FAST_ALPHA = 2 / (FAST_SPAN + 1);
const SLOW_ALPHA = 2 / (SLOW_SPAN + 1);

const START_BTC = 1_000_000_000_000; // pBTC

let balance = START_BTC;
const pos = new Map<string, number>(); // asset -> qty in 1e-12 units
const latestClose = new Map<string, number>(); // asset -> close in pBTC
const pending = new Map<string, { side: "buy" | "sell"; t: number; value: number }>();
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
let step = 0;
let lastT: number | null = null;

function totalHoldings(): number {
  let e = balance;
  for (const [asset, qty] of pos) {
    const close = latestClose.get(asset);
    if (qty > 0 && close !== undefined) e += Math.floor((qty * close) / 1e12);
  }
  return e;
}

function decide(line: string): { action: "hold" } | { action: "buy" | "sell"; pct: number } {
  const hold = { action: "hold" } as const;
  let c: any;
  try {
    c = JSON.parse(line);
  } catch {
    return hold;
  }
  if (typeof c !== "object" || c === null) return hold;
  const asset = c.asset;
  const t = c.t;
  const open = c.open;
  const close = c.close;
  if (
    typeof asset !== "string" ||
    typeof t !== "number" ||
    !Number.isInteger(t) ||
    typeof open !== "string" ||
    !/^\d+$/.test(open) ||
    typeof close !== "string" ||
    !/^\d+$/.test(close)
  ) {
    return hold;
  }
  const openP = Number(open);
  const closeP = Number(close);
  if (!Number.isSafeInteger(openP) || !Number.isSafeInteger(closeP) || openP <= 0 || closeP <= 0) {
    return hold;
  }

  // Settle the pending order: it filled at this candle's open only when this
  // line is the very next step for the asset; otherwise it was rejected.
  const p = pending.get(asset);
  if (p !== undefined) {
    pending.delete(asset);
    if (t === p.t + STEP_MS) {
      if (p.side === "buy") {
        const qty = Math.floor((Math.floor((p.value * 9970) / 10000) * 1e12) / openP);
        if (qty > 0) {
          balance -= p.value;
          pos.set(asset, (pos.get(asset) ?? 0) + qty);
        }
      } else {
        const proceeds = Math.floor((Math.floor((p.value * openP) / 1e12) * 9970) / 10000);
        balance += proceeds;
        const left = (pos.get(asset) ?? 0) - p.value;
        if (left > 0) pos.set(asset, left);
        else pos.delete(asset);
      }
    }
  }
  latestClose.set(asset, closeP);

  // EMAs of the log close price.
  const lp = Math.log(closeP);
  if (!emaFast.has(asset)) {
    emaFast.set(asset, lp);
    emaSlow.set(asset, lp);
  } else {
    emaFast.set(asset, emaFast.get(asset)! + FAST_ALPHA * (lp - emaFast.get(asset)!));
    emaSlow.set(asset, emaSlow.get(asset)! + SLOW_ALPHA * (lp - emaSlow.get(asset)!));
  }

  const held = (pos.get(asset) ?? 0) > 0;
  const uptrend = emaFast.get(asset)! > emaSlow.get(asset)!;
  if (held) {
    if (!uptrend) {
      pending.set(asset, { side: "sell", t, value: pos.get(asset)! });
      return { action: "sell", pct: 100 };
    }
    return hold;
  }
  // A buy already waiting to fill for this asset blocks a second one: without
  // this, the lines for the other assets in between would let the bot queue a
  // second buy for the same asset before the first has filled, doubling the
  // intended 30% exposure (and risking a rejected over-spend).
  if (pending.get(asset)?.side === "buy") return hold;
  if (step >= SLOW_SPAN && step < NO_BUY_AFTER_STEP && uptrend && closeP > Math.exp(emaFast.get(asset)!)) {
    const spend = Math.floor((totalHoldings() * BUY_PCT) / 100);
    const pendingSpend = [...pending.values()].reduce((s, o) => (o.side === "buy" ? s + o.value : s), 0);
    if (spend > 0 && spend <= balance - pendingSpend) {
      pending.set(asset, { side: "buy", t, value: spend });
      return { action: "buy", pct: BUY_PCT };
    }
  }
  return hold;
}

async function main(): Promise<void> {
  const rl = (await import("node:readline")).createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    let t: unknown = null;
    try {
      t = JSON.parse(line).t;
    } catch {
      t = null;
    }
    if (typeof t === "number" && t !== lastT) {
      step += 1;
      lastT = t;
    }
    process.stdout.write(JSON.stringify(decide(line)) + "\n");
  }
}

main();
