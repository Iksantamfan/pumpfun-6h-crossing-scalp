// Crossing Scalp: enter a proven coin the moment it crosses real SOL 10, then pyramid
// aggressively inside a tight take-profit / stop-loss window.
//
// Dev-window facts behind it:
//  - Dead coins are obvious early (a handful of trades, <1 SOL net inflow, price flat).
//    Coins that reach real SOL 10 with >=20 trades, >=10 distinct buyers and >=2 SOL net
//    inflow in the last 100 slots are the live ones; 27/35 completers migrate in their
//    create slot (one ~85 SOL buy) and are uncatchable, so they are ignored.
//  - A plain TP/SL scalp at the crossing has a small positive edge (sequential first-hit
//    backtest: TP+60%/SL-5% ~ +0.09/trade); riding winners with a stop only is negative —
//    profits must be taken, because a single whale sell can crash a coin 60% in one trade
//    and any stop fills after the crash.
//  - The edge scales with pyramiding INSIDE the tight window: adds of 0.3 SOL on every
//    0.5% step-up, up to 4 SOL per coin, all exited together at +40% or -10% of the entry
//    price (or after 200 slots). Loose exits and late adds destroy value on this data; the
//    tight window is what keeps the adds profitable.
//  - Swept on the dev window over several failed-tx draws (mean +2.3 SOL, worst draw
//    +2.1, dd 0.15, 54 coins, ~310 fills); the final window is fresh data, so the numbers
//    are indicative, not a promise.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve a coin must reach (first crossing) to become an entry candidate. */
  entryRq: number;
  /** Entry must happen within this many slots after the rq crossing. */
  entryAfterCross: number;
  /** Entry signal lookback window (slots). */
  entryWindow: number;
  /** Min trades / distinct buyers / net buy SOL in the entry window. */
  minTrades: number;
  minBuyers: number;
  minNetSol: number;
  /** Price now vs create price: lower and upper bound at entry. */
  minMult: number;
  maxMult: number;
  /** Max age (slots since CreateEvent) for a first entry. */
  maxAge: number;
  /** Max creator-sold SOL in the entry window before a coin is skipped. */
  maxDevSellSol: number;
  /** Test buy (SOL) and each scale add (SOL). */
  initialSol: number;
  addSol: number;
  /** Max SOL invested in one coin, and across all positions. */
  stakeCeiling: number;
  maxExposureSol: number;
  /** Scale add only while price is at least this far above the last buy's price. */
  addStep: number;
  /** Scale add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Test phase: bank testBankPart of the position at entryPrice * testTp; stop out below
   *  entryPrice * testSl. Timeout (slots) to exit a test that went nowhere. */
  testTp: number;
  testBankPart: number;
  testSl: number;
  testTimeout: number;
  /** Scale phase: tranche TPs at entryPrice * tpLevels[i], selling tpParts[i] of holdings. */
  tpLevels: number[];
  tpParts: number[];
  /** Scale phase stop loss (price below entryPrice * (1 - stopLoss)) and trailing stop on
   *  price (arms once peakPrice >= entryPrice * (1 + trailArm); exits below
   *  peakPrice * (1 - trail)). Price-based so pyramid adds can't trip them. */
  stopLoss: number;
  /** Allow pyramid adds while still in the test phase (a "scaled scalp": adds ride the
   *  same tight test TP/SL as the initial stake). */
  addInTest: boolean;
  trailArm: number;
  trail: number;
  /** Exit after this many slots held (unless value >= cost * (1 + holdIfUp)). */
  maxHold: number;
  holdIfUp: number;
  /** Exit when net SOL over exitFlowWindow slots falls below -exitFlowSol. */
  exitFlowWindow: number;
  exitFlowSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Hold on (no trail/fade/time exit) once real SOL passes this: completion is near. */
  rideRq: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxPositions: number;
}

export const DEFAULT_PARAMS: Params = {
  entryRq: 10,
  entryAfterCross: 0,
  entryWindow: 100,
  minTrades: 20,
  minBuyers: 10,
  minNetSol: 2,
  minMult: 1.2,
  maxMult: 6,
  maxAge: 20000,
  maxDevSellSol: 5,
  initialSol: 0.1,
  addSol: 0.3,
  stakeCeiling: 4,
  maxExposureSol: 9,
  addStep: 0.005,
  addNetSol: 0,
  buySlipBps: 10000,
  testTp: 1.4,
  testBankPart: 1,
  testSl: 0.9,
  testTimeout: 200,  tpLevels: [2, 3, 5],
  tpParts: [0.25, 0.25, 0.25],
  stopLoss: 0.2,
  trailArm: 0.4,
  trail: 0.25,
  addInTest: true,
  maxHold: 8000,
  holdIfUp: 0.5,
  exitFlowWindow: 100,
  exitFlowSol: 5,
  bigSellSol: 5,
  rideRq: 70,
  cooldown: 150,
  maxEntries: 1,
  maxPositions: 5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  creator: string;
  /** Price (vq/vt) at the CreateEvent. */
  createPrice: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  /** Largest single sell seen (SOL). */
  bigSell: number;
  /** First slot the coin's real SOL reached entryRq (null = not yet). */
  crossedAt: number | null;
}

interface Held {
  opened: number;
  /** Best price (vq/vt) seen while scaled — the trail tracks price, not blended cost, because
   *  pyramid adds pull the value/cost ratio toward 1.0 and would trip a ratio trail spuriously. */
  peakPrice: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  /** Price at the first buy decision (anchor for the tranche levels). */
  entryPrice: number;
  /** Bitmask of tpLevels already sold. */
  tpHit: number;
  /** false = test phase (no adds yet), true = scaled phase. */
  scaled: boolean;
  /** Slot the test bank happened (adds wait until the bank sell has filled). */
  scaledAt: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  const keep = Math.max(p.entryWindow, p.exitFlowWindow) + 50;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: '', createPrice: 0, trades: [], entries: 0, lastExit: -1e12, bigSell: 0, crossedAt: null };
      tapes.set(mint, t);
    }
    return t;
  };

  const windowStats = (t: Tape, now: number, w: number) => {
    let net = 0;
    let trades = 0;
    const buyers = new Set<string>();
    let devSell = 0;
    for (const tr of t.trades) {
      if (tr.slot <= now - w) continue;
      trades++;
      if (tr.buy) {
        net += tr.sol;
        buyers.add(tr.user);
      } else {
        net -= tr.sol;
        if (tr.user === t.creator) devSell += tr.sol;
      }
    }
    return { net, trades, buyers: buyers.size, devSell };
  };

  /** Largest single sell (SOL) in the last `w` slots. */
  const maxSell = (t: Tape, now: number, w: number): number => {
    let m = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      if (!tr.buy && tr.sol > m) m = tr.sol;
    }
    return m;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          traded.add(e.mint);
          if (!e.is_buy && sol > t.bigSell) t.bigSell = sol;
          if (t.crossedAt === null && Number(e.real_quote_reserves) / LAMPORTS >= p.entryRq) t.crossedAt = e.slot;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const reservesOf = (mint: Pubkey) => {
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        if (!curve && !mk) return null;
        return {
          vq: mk ? Number(mk.virtual_quote_reserves) : Number(curve!.virtual_quote_reserves),
          vt: mk ? Number(mk.virtual_token_reserves) : Number(curve!.virtual_token_reserves),
          rq: mk ? Number(mk.real_quote_reserves) : Number(curve!.real_quote_reserves),
        };
      };
      const valueOf = (mint: Pubkey, tokens: bigint): number => {
        const r = reservesOf(mint);
        if (r === null) return 0;
        const n = Number(tokens);
        return ((n * r.vq) / (r.vt + n) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const t = tapeOf(mint);
        const r = reservesOf(mint);
        if (r === null) continue;
        const rqSol = r.rq / LAMPORTS;
        const price = r.vt > 0 ? r.vq / r.vt : 0;
        const value = valueOf(mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const ratio = cost > 0 ? value / cost : 0;
        if (price > h.peakPrice) h.peakPrice = price;
        const riding = rqSol >= p.rideRq;
        let exit = h.exiting;
        if (!h.scaled) {
          // Test phase: bank half at testTp, stop out at testSl, timeout at testTimeout.
          if (!pendingByMint.has(mint)) {
            if (price >= h.entryPrice * p.testTp) {
              const part = (pos.token_amount * BigInt(Math.round(p.testBankPart * 10000))) / 10000n;
              if (part > 0n && part <= pos.token_amount && orders.length < cap) {
                orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
                if (part < pos.token_amount) {
                  h.scaled = true;
                  h.scaledAt = now;
                  h.peakPrice = price;
                }
              }
            } else if (price <= h.entryPrice * p.testSl) {
              exit = true;
            } else if (now - h.opened > p.testTimeout) {
              exit = true;
            }
          }
        } else {
          // Scale phase exits first (a full exit supersedes any tranche sale this batch).
          if (!exit && price < h.entryPrice * (1 - p.stopLoss)) exit = true;
          if (!exit && !riding && h.peakPrice >= h.entryPrice * (1 + p.trailArm) && price < h.peakPrice * (1 - p.trail)) exit = true;
          if (!exit && !riding && flow(t, now, p.exitFlowWindow) < -Math.max(p.exitFlowSol, 0.15 * rqSol)) exit = true;
          if (!exit && !riding && maxSell(t, now, 30) >= p.bigSellSol) exit = true;
          if (!exit && !riding && now - h.opened > p.maxHold && ratio < 1 + p.holdIfUp) exit = true;
          // Tranche TPs at multiples of entry price (only when not exiting).
          if (!exit && !pendingByMint.has(mint)) {
            for (let i = 0; i < p.tpLevels.length; i++) {
              if ((h.tpHit & (1 << i)) !== 0) continue;
              if (price < h.entryPrice * p.tpLevels[i]!) continue;
              const part = (pos.token_amount * BigInt(Math.round(p.tpParts[i]! * 10000))) / 10000n;
              if (part > 0n && part < pos.token_amount && orders.length < cap) {
                orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
                h.tpHit |= 1 << i;
                break;
              } else if (part >= pos.token_amount) {
                h.tpHit |= 1 << i;
                break;
              }
            }
          }
        }
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and scale adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(p.maxPositions, state.hello.caps.max_open_positions) - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const r = reservesOf(mint);
        if (r === null) continue;
        const price = r.vt > 0 ? r.vq / r.vt : 0;
        if (price <= 0) continue;
        const rqSol = r.rq / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (t.created === null || t.crossedAt === null) continue;
          if (now - t.created > p.maxAge) continue;
          if (now - t.crossedAt > p.entryAfterCross) continue;
          if (rqSol < p.entryRq) continue;
          const st = windowStats(t, now, p.entryWindow);
          if (st.trades < p.minTrades || st.buyers < p.minBuyers) continue;
          if (st.net < p.minNetSol) continue;
          if (st.devSell > p.maxDevSellSol) continue;
          if (t.createPrice <= 0) continue;
          const mult = price / t.createPrice;
          if (mult < p.minMult || mult > p.maxMult) continue;
          want = Math.min(p.initialSol, p.stakeCeiling);
        } else {
          // Scale adds: in the scaled phase, or in the test phase when addInTest is on.
          if ((!h.scaled && !p.addInTest) || now - h.scaledAt < 3 || h.exiting || !h.filled || h.invested >= p.stakeCeiling - 0.005) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.entryWindow) < p.addNetSol) continue;
          if (rqSol > p.entryRq * 7) continue;
          want = Math.min(p.addSol, p.stakeCeiling - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakPrice: price, invested: amount, exiting: false, filled: false, lastAddPrice: price, entryPrice: price, tpHit: 0, scaled: false, scaledAt: -1 });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }
      return orders;
    },
  };
}
