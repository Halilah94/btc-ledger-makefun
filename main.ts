// BTC Ledger bot — "Slow Rider".
//
// Reads one 15-minute candle per line on stdin (ETH, SOL, RAY, quoted in
// pBTC per whole unit) and answers each with exactly one decision line:
// {"action":"hold"} or {"action":"buy"|"sell","pct":N}.
//
// Idea, in one sentence: ride a slow trend with most of the money, and get
// out only when the price itself proves the ride over — a 5% trailing stop
// from the highest close since entry, plus a 3% portfolio stop on total
// holdings. No trade is ever taken on a guess about the future: every
// decision uses only candles already closed.
//
// The score is final BTC times (1 - worst drawdown), so the design optimises
// for three things at once: staying invested through the small dips that
// trend-following usually whipsaws on, capping the drawdown when a real
// reversal comes, and trading rarely (each trade costs 0.3%, and the
// minimum size is 20% of total holdings).
//
// The bot keeps its own exact replica of the harness ledger (balances,
// positions, pending fills at the next candle's open, the 0.3% fee), so it
// always knows its total holdings E and only ever sends orders that can
// fill. All money math is BigInt; only the moving averages use floating
// point, and they are a pure function of the closes seen, so two runs on
// the same candles give the same answers.

import * as readline from "node:readline";

const PBTC = 10n ** 12n;
const START_PBTC = 10n ** 12n;
const FEE_KEPT_NUM = 9970n; // a trade keeps 99.7% after the 0.3% fee
const FEE_KEPT_DEN = 10000n;
const STEP_MS = 900000; // 15 minutes

const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

// Strategy constants (see STRATEGY.md for why these values).
const FAST_N = 24; // fast EMA, 6 hours
const SLOW_N = 96; // slow EMA, 24 hours — also the warm-up length
const ALLOC_PCT = 30; // percent of total holdings per asset on entry
const TRAIL_PCT = 5; // sell when the close falls this far below the peak close
const PSTOP_PCT = 3; // sell when total holdings fall this far below their peak

interface Candle {
  asset: Asset;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

interface Pending {
  asset: Asset;
  side: "buy" | "sell";
  /** Buy: pBTC to spend. Sell: quantity in 10^-12 units. */
  amount: bigint;
  decidedT: number;
}

class AssetState {
  closes: number[] = [];
  emaFast: number | null = null;
  emaSlow: number | null = null;
  qty = 0n;
  entryOpen = 0n; // open the current position filled at (0 when flat)
  peakClose = 0n; // highest close since entry (0 when flat)

  noteClose(close: bigint): void {
    const c = Number(close);
    this.closes.push(c);
    const kf = 2 / (FAST_N + 1);
    const ks = 2 / (SLOW_N + 1);
    this.emaFast = this.emaFast === null ? c : c * kf + this.emaFast * (1 - kf);
    this.emaSlow = this.emaSlow === null ? c : c * ks + this.emaSlow * (1 - ks);
    if (this.qty > 0n && c > Number(this.peakClose)) this.peakClose = close;
  }
}

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_KEPT_NUM) / FEE_KEPT_DEN;

class Bot {
  btc = START_PBTC;
  latest = new Map<Asset, bigint>();
  pending: Pending[] = [];
  states = new Map<Asset, AssetState>(
    ASSETS.map((a) => [a, new AssetState()]),
  );
  peakEquity = START_PBTC;

  /** Total holdings: BTC balance plus every position at its latest close. */
  equity(): bigint {
    let e = this.btc;
    for (const a of ASSETS) {
      const q = this.states.get(a)!.qty;
      if (q > 0n) e += value(q, this.latest.get(a)!);
    }
    return e;
  }

  /** Apply this asset's pending fills at this line's open. */
  applyFills(cd: Candle): void {
    const st = this.states.get(cd.asset)!;
    const rest: Pending[] = [];
    for (const p of this.pending) {
      if (p.asset !== cd.asset) {
        rest.push(p);
        continue;
      }
      if (p.side === "buy") {
        const q = (afterFee(p.amount) * PBTC) / cd.open;
        if (q === 0n) continue; // rejected at the fill: quantity floors to 0
        this.btc -= p.amount;
        st.qty += q;
        st.entryOpen = cd.open;
        st.peakClose = cd.open;
      } else {
        const gross = value(p.amount, cd.open);
        this.btc += afterFee(gross);
        st.qty -= p.amount;
        if (st.qty === 0n) {
          st.entryOpen = 0n;
          st.peakClose = 0n;
        }
      }
    }
    this.pending = rest;
  }

  /** Drop orders that can no longer fill: decided two steps ago, the asset
   *  had no candle at the next step, so the harness rejected them. */
  dropStale(t: number): void {
    this.pending = this.pending.filter(
      (p) => p.decidedT + 2 * STEP_MS > t,
    );
  }

  tryBuy(asset: Asset, pct: number, t: number): string {
    const e = this.equity();
    const want = (e * BigInt(pct)) / 100n;
    if (want <= 0n) return hold();
    const waiting = this.pending.reduce(
      (s, p) => (p.side === "buy" ? s + p.amount : s),
      0n,
    );
    if (want > this.btc - waiting) return hold(); // would be rejected
    this.pending.push({ asset, side: "buy", amount: want, decidedT: t });
    return JSON.stringify({ action: "buy", pct });
  }

  trySell(asset: Asset, pct: number, t: number): string {
    const st = this.states.get(asset)!;
    const e = this.equity();
    const want = (e * BigInt(pct)) / 100n;
    const selling = this.pending.reduce(
      (s, p) => (p.side === "sell" && p.asset === asset ? s + p.amount : s),
      0n,
    );
    const left = st.qty - selling;
    if (left <= 0n) return hold();
    const q = (want * PBTC) / this.latest.get(asset)!;
    if (q === 0n) return hold();
    const amount = q >= left ? left : q;
    this.pending.push({ asset, side: "sell", amount, decidedT: t });
    return JSON.stringify({ action: "sell", pct });
  }

  decide(cd: Candle): string {
    const st = this.states.get(cd.asset)!;
    this.applyFills(cd);
    this.dropStale(cd.t);
    this.latest.set(cd.asset, cd.close);
    st.noteClose(cd.close);

    const e = this.equity();
    if (e > this.peakEquity) this.peakEquity = e;

    // Portfolio stop: total holdings fell 3% below their peak. Sell this
    // asset out and re-arm the stop at the new, lower level.
    if (st.qty > 0n && e * 100n < this.peakEquity * BigInt(100 - PSTOP_PCT)) {
      this.peakEquity = e;
      return this.trySell(cd.asset, 100, cd.t);
    }

    // Warm-up: no signal until the slow average has a full day of closes.
    if (st.closes.length < SLOW_N) return hold();

    // Enter when the fast average is above the slow one.
    if (st.qty === 0n && st.emaFast! > st.emaSlow!) {
      return this.tryBuy(cd.asset, ALLOC_PCT, cd.t);
    }

    // Exit only on the trailing stop: the close fell 5% below the highest
    // close since entry. Short wiggles in the averages never sell.
    if (
      st.qty > 0n &&
      cd.close * 100n < st.peakClose * BigInt(100 - TRAIL_PCT)
    ) {
      return this.trySell(cd.asset, 100, cd.t);
    }

    return hold();
  }
}

function hold(): string {
  return '{"action":"hold"}';
}

function main(): void {
  const bot = new Bot();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line: string) => {
    let decision = hold();
    try {
      const raw = JSON.parse(line) as {
        asset?: unknown;
        t?: unknown;
        open?: unknown;
        high?: unknown;
        low?: unknown;
        close?: unknown;
      };
      if (
        typeof raw.asset === "string" &&
        (ASSETS as readonly string[]).includes(raw.asset) &&
        typeof raw.t === "number" &&
        typeof raw.open === "string" &&
        typeof raw.close === "string"
      ) {
        const cd: Candle = {
          asset: raw.asset as Asset,
          t: raw.t,
          open: BigInt(raw.open),
          high: typeof raw.high === "string" ? BigInt(raw.high) : 0n,
          low: typeof raw.low === "string" ? BigInt(raw.low) : 0n,
          close: BigInt(raw.close),
        };
        decision = bot.decide(cd);
      }
    } catch {
      decision = hold();
    }
    process.stdout.write(decision + "\n");
  });
  rl.on("close", () => process.exit(0));
}

main();
