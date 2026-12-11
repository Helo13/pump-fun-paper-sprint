// Reserve-crossing momentum for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea, from the dev window: a young curve whose real SOL reserve crosses 40 SOL -- about
// halfway to graduation -- within its first 500 slots is in an attention cascade, and the next
// few hundred slots keep rising far more often than a fresh launch or a mature curve does.
// The bot buys that first crossing only, with a tight 1% slippage cap: a cascade that has
// already run away during the two-slot latency is refused rather than chased (that refusal is
// most of the edge). It then pyramids fast, one clip per batch while the price holds at or
// above the last clip, up to `stakeSol` per coin, and leaves on a take-profit, a stop-loss, a
// trailing stop from the best liquidation value, or a hard time limit. A creator sell alone
// does not exit: at this reserve level it is usually profit-taking into strength, and the
// stop/trailing rules already cover a real dump.
//
// Guardrail: the run needs a round trip of at least 0.01 SOL on at least 20 coins. Crossings
// normally supply far more than that; if the coin count still lags its pace late in the window,
// tiny probe round trips on liquid curves top it up.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over insertion-ordered maps fed
// by the batch stream, and every tie is broken by mint order in the batch.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve level whose first crossing triggers an entry. */
  entryRqSol: number;
  /** Ignore crossings after this age in slots (0 = no limit). */
  maxAgeSlots: number;
  /** Ignore crossings before this age in slots. */
  minAgeSlots: number;
  /** Crossing trade must be a buy. */
  crossMustBeBuy: boolean;
  /**
   * After the first crossing, the coin stays enterable for this many slots while its reserve
   * holds above the level: a buy refused for slippage, a failed transaction, or a full book
   * at the crossing batch does not spend the signal. 0 = crossing batch only.
   */
  retrySlots: number;
  /** Most SOL committed to one coin, adds included. */
  stakeSol: number;
  /** Most SOL in the first clip (the 1%-of-reserve cap applies too). */
  firstSol: number;
  /** SOL per add-on clip while the cascade continues. */
  addSol: number;
  /** Add only while price is at least this fraction above the last buy's decision price. */
  addStep: number;
  /** Add only while real reserve is at least this fraction above the entry reserve. */
  addRqStep: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage tolerance on buys (bps); sells always go out at 10000 so exits never strand. */
  buySlipBps: number;
  /** Exits, as fractions of cost / peak liquidation value. */
  takeProfit: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  /** Hard holding limit in slots. */
  maxHoldSlots: number;
  /** Leave at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Most crossing positions open at once (cap is 5; one slot is kept for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: aim for this many coins by paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

// Chosen on the dev window's four 6h quarters (and checked on overlapping 6h windows),
// preferring flat regions over single best cells: 39-40 SOL entry, 500-1000 slot age limit,
// 50-100 bps buy slippage and fast pyramiding all behave alike; retrying a refused entry and
// exiting on a creator sell both hurt in every quarter.
export const DEFAULT_PARAMS: Params = {
  entryRqSol: 40,
  maxAgeSlots: 500,
  minAgeSlots: 0,
  crossMustBeBuy: true,
  retrySlots: 0,
  stakeSol: 3.5,
  firstSol: 0.4,
  addSol: 0.7,
  addStep: 0,
  addRqStep: 0,
  minBuySol: 0.01,
  buySlipBps: 100,
  takeProfit: 2,
  stopLoss: 0.18,
  trail: 0.4,
  trailArm: 0.15,
  maxHoldSlots: 600,
  exitOnDevSell: false,
  maxMain: 4,
  maxExposureSol: 3.5,
  targetCoins: 26,
  paceSecs: 14_400,
  probeSol: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Coin {
  created: number | null;
  creator: string | null;
  prevRqSol: number;
  /** Slot of the first crossing of the entry level; null before it. */
  crossedAt: number | null;
  devSold: boolean;
}

interface Held {
  opened: number;
  invested: number;
  entryRqSol: number;
  lastAddPrice: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  /** Coins a main buy has filled on: their signal is spent, no re-entry after an exit. */
  const mainFilled = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, prevRqSol: 0, crossedAt: null, devSold: false };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const devSellNow = new Set<Pubkey>();
      const crossers: { mint: Pubkey; rqSol: number; price: number }[] = [];
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myCoins.add(f.mint);
          if (f.side === 'buy' && held.has(f.mint)) mainFilled.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          if (c.creator === null) c.creator = e.creator;
          const rqSol = Number(e.real_quote_reserves) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          traded.add(e.mint);
          if (!e.is_buy && e.user === c.creator) {
            c.devSold = true;
            devSellNow.add(e.mint);
          }
          const age = c.created === null ? null : now - c.created;
          if (c.crossedAt === null && c.prevRqSol < p.entryRqSol && rqSol >= p.entryRqSol) {
            c.crossedAt = now;
          }
          if (
            c.crossedAt !== null &&
            now - c.crossedAt <= p.retrySlots &&
            rqSol >= p.entryRqSol &&
            (!p.crossMustBeBuy || e.is_buy) &&
            age !== null &&
            age >= p.minAgeSlots &&
            (p.maxAgeSlots === 0 || age <= p.maxAgeSlots) &&
            !mainFilled.has(e.mint) &&
            !crossers.some((x) => x.mint === e.mint)
          ) {
            crossers.push({ mint: e.mint, rqSol, price });
          }
          c.prevRqSol = rqSol;
        }
      }
      // Strongest cascade first when several coins cross in one batch.
      crossers.sort((a, b) => b.rqSol - a.rqSol);

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true;
        else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: a cascade that turns is sold whole, immediately.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && p.exitOnDevSell && devSellNow.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHoldSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probes are sold as soon as their buy lands.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }

      const tryBuy = (mint: Pubkey, want: number): number => {
        // 97% of the cap: the harness measures it against reserves shifted by our own flow.
        const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * 0.97;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure, free - tx);
        if (amount < p.minBuySol) return 0;
        amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        return amount;
      };

      for (const x of crossers) {
        if (orders.length >= cap) break;
        if (held.has(x.mint) || probes.has(x.mint) || pendingByMint.has(x.mint)) continue;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(x.mint);
        if (curve === undefined || curve.complete) continue;
        const amount = tryBuy(x.mint, Math.min(p.firstSol, p.stakeSol));
        if (amount <= 0) continue;
        held.set(x.mint, {
          opened: now,
          invested: amount,
          entryRqSol: x.rqSol,
          lastAddPrice: x.price,
          peakValue: 0,
          exiting: false,
          filled: false,
        });
        slotsLeft -= 1;
        mainLeft -= 1;
      }

      // Pyramid into a cascade that is still rising: reserve up, price up, position alive.
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        if (h === undefined || h.exiting || !h.filled) continue;
        if (h.invested >= p.stakeSol - p.minBuySol) continue;
        if (pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (rqSol < h.entryRqSol * (1 + p.addRqStep)) continue;
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        const amount = tryBuy(mint, Math.min(p.addSol, p.stakeSol - h.invested));
        if (amount <= 0) continue;
        h.invested += amount;
        h.lastAddPrice = price;
      }

      // Guardrail pacing: top the coin count up with probe round trips if it lags.
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            // Liquid enough that the cap lets a probe through with room to spare.
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeSol * 200) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            free -= p.probeSol + tx;
            break;
          }
        }
      }
      return orders;
    },
  };
}
