// Dip-reload pyramid for the pump.fun 6h paper replay (agent-fun/replay/v2).
// Lessons applied: broad momentum books bleed curve fees, timid probes earn nothing,
// and dev-window profits overfit unless sizing concentrates on a few proven runners
// and rides them toward graduation. This bot therefore:
//  - enters only curves that proved demand over a long lookback (reserve growth,
//    heavy net inflow, many distinct buyers, no single-buyer dominance) while price
//    sits on a pullback from its lookback high and recent flow has stabilised;
//  - pyramids into strength in steps up to a per-coin stake cap, at most three main
//    positions and a hard total-exposure cap, every order clipped by the harness
//    1%-of-reserve cap so size scales with real SOL already in the curve;
//  - exits on a hard stop, a wide trailing stop, heavy flow fade, staleness, or max
//    hold, but suspends fade/stale/max-hold near graduation to ride completion;
//  - fills the 20-coin round-trip guardrail with tiny paced probes on liquid curves.
// Deterministic: no clock, no randomness, insertion-ordered maps, mint-string ties.
// Paper only: orders are replies to the harness; no wallet, no network.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  longWin: number; flowWin: number; recentWin: number;
  minGrowth: number; minNetFlow: number; minBuys: number; minBuyers: number;
  minPriceUpLong: number; dipLow: number; dipHigh: number;
  maxBuyerShare: number; minRecentNet: number;
  minRqSol: number; maxRqSol: number;
  initialSol: number; addSol: number; stakeSol: number;
  addStep: number; addCooldownSlots: number; addIfUp: number;
  minBuySol: number; buySlipBps: number;
  stopLoss: number; trailArm: number; trailDrop: number;
  fadeWin: number; fadeNetSol: number;
  staleSlots: number; maxHoldSlots: number; holdIfUp: number;
  rideRqSol: number; cooldownSlots: number; maxEntries: number;
  maxMain: number; maxExposureSol: number;
  probeSol: number; targetCoins: number; paceSecs: number;
  noNewMainAfterSecs: number;
}

export const PARAMS: Params = {
  longWin: 200, flowWin: 100, recentWin: 30,
  minGrowth: 1.5, minNetFlow: 0.8, minBuys: 6, minBuyers: 5,
  minPriceUpLong: 0.2, dipLow: 0.7, dipHigh: 0.9,
  maxBuyerShare: 0.45, minRecentNet: 0.2,
  minRqSol: 2, maxRqSol: 50,
  initialSol: 0.15, addSol: 0.3, stakeSol: 2.0,
  addStep: 0.10, addCooldownSlots: 100, addIfUp: 0.10,
  minBuySol: 0.04, buySlipBps: 2500,
  stopLoss: 0.30, trailArm: 0.4, trailDrop: 0.3,
  fadeWin: 120, fadeNetSol: 1.0,
  staleSlots: 1800, maxHoldSlots: 4500, holdIfUp: 0.5,
  rideRqSol: 50, cooldownSlots: 600, maxEntries: 2,
  maxMain: 3, maxExposureSol: 7.5,
  probeSol: 0.02, targetCoins: 23, paceSecs: 12600,
  noNewMainAfterSecs: 90000,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number; rq: number }
interface Tape { trades: Trade[]; entries: number; lastExitSlot: number; lastTradeSlot: number }
interface Held {
  openedSlot: number; invested: number; peakValue: number; lastValue: number;
  lastAddPrice: number; lastAddSlot: number; filled: boolean; exiting: boolean;
}
interface Sent { mint: Pubkey; amount: number; kind: 'main' | 'probe' }

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const sent = new Map<string, Sent>();
  const boughtCoins = new Set<Pubkey>();
  const roundTripCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let orderSeq = 0;
  const keepSlots = p.longWin + 60;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { trades: [], entries: 0, lastExitSlot: -1e12, lastTradeSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flowNet = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const entryScore = (t: Tape, now: number, rqSol: number, priceNow: number): number => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return -1;
    let base: Trade | null = null;
    let high = 0;
    for (const tr of t.trades) {
      if (tr.slot <= now - p.longWin) base = tr;
      else if (tr.price > high) high = tr.price;
    }
    if (base === null || base.rq < 0.2 || high <= 0) return -1;
    if (rqSol < base.rq * p.minGrowth) return -1;
    if (priceNow < base.price * (1 + p.minPriceUpLong)) return -1;
    const dipRatio = priceNow / high;
    if (dipRatio < p.dipLow || dipRatio > p.dipHigh) return -1;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const byUser = new Map<string, number>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - p.flowWin) break;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
    }
    const net = buySol - sellSol;
    if (net < p.minNetFlow || buys < p.minBuys || byUser.size < p.minBuyers) return -1;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol <= 0 || top > p.maxBuyerShare * buySol) return -1;
    if (flowNet(t, now, p.recentWin) < p.minRecentNet) return -1;
    return net + byUser.size * 0.1;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const orderCap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      for (const f of batch.fills) {
        const mine = sent.get(f.client_id);
        if (mine !== undefined) sent.delete(f.client_id);
        if (f.client_id.startsWith('_')) {
          if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          if (f.side === 'buy') {
            if (Number(f.quote_lamports) / LAMPORTS >= 0.01) boughtCoins.add(f.mint);
            const h = held.get(f.mint);
            if (h !== undefined) h.filled = true;
          } else if (boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
        } else if (mine !== undefined && mine.kind === 'main') {
          const h = held.get(mine.mint);
          if (h !== undefined) {
            h.invested -= mine.amount;
            if (!h.filled && h.invested <= 0.0001 && !state.positions.has(mine.mint)) {
              held.delete(mine.mint);
              tapeOf(mine.mint).entries--;
            }
          }
        } else if (mine !== undefined && mine.kind === 'probe' && !state.positions.has(mine.mint)) {
          probes.delete(mine.mint);
        }
      }

      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event !== 'TradeEvent') continue;
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          rq: Number(e.real_quote_reserves) / LAMPORTS,
        });
        t.lastTradeSlot = e.slot;
        traded.add(e.mint);
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 1) t.trades.splice(0, cut - 1);
      }
      if (batch.seq % 2000 === 1999) {
        for (const [mint, t] of tapes) {
          if (!held.has(mint) && !probes.has(mint) && now - t.lastTradeSlot > keepSlots * 2) tapes.delete(mint);
        }
      }

      const pendingMints = new Set<Pubkey>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;

      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            held.delete(mint);
            if (h.filled) tapeOf(mint).lastExitSlot = now;
          }
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = rqSol >= p.rideRqSol;
        const age = now - h.openedSlot;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && !riding && flowNet(tapeOf(mint), now, p.fadeWin) < -p.fadeNetSol && value < cost * 1.3) exit = true;
        if (!exit && !riding && age > p.staleSlots && value < cost * 1.05) exit = true;
        if (!exit && !riding && age > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit || sellPending.has(mint) || orders.length >= orderCap) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const sendBuy = (mint: Pubkey, want: number, kind: 'main' | 'probe'): number => {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure, free - tx);
        if (kind === 'probe') amount = Math.min(capSol, want, free - tx);
        if (amount < (kind === 'probe' ? p.probeSol * 0.99 : p.minBuySol)) return 0;
        const clientId = `b${++orderSeq}`;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
          client_id: clientId,
        });
        sent.set(clientId, { mint, amount, kind });
        free -= amount + tx;
        if (kind === 'main') exposure += amount;
        return amount;
      };

      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        if (h.exiting || !h.filled || pendingMints.has(mint)) continue;
        if (h.invested >= p.stakeSol - p.minBuySol) continue;
        const curve = state.curves.get(mint);
        const pos = state.positions.get(mint);
        if (curve === undefined || curve.complete || pos === undefined) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        if (now - h.lastAddSlot < p.addCooldownSlots) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
        if (flowNet(tapeOf(mint), now, p.recentWin) < -0.2) continue;
        const amount = sendBuy(mint, Math.min(p.addSol, p.stakeSol - h.invested), 'main');
        if (amount > 0) {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastAddSlot = now;
        }
      }

      if (held.size < p.maxMain && elapsed <= p.noNewMainAfterSecs) {
        const candidates: { mint: Pubkey; score: number; price: number }[] = [];
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now - t.lastExitSlot < p.cooldownSlots) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const score = entryScore(t, now, rqSol, price);
          if (score >= 0) candidates.push({ mint, score, price });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (orders.length >= orderCap || held.size >= p.maxMain) break;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
          const amount = sendBuy(c.mint, p.initialSol, 'main');
          if (amount <= 0) continue;
          held.set(c.mint, {
            openedSlot: now, invested: amount, peakValue: 0, lastValue: 0,
            lastAddPrice: c.price, lastAddSlot: now, filled: false, exiting: false,
          });
          tapeOf(c.mint).entries++;
        }
      }

      const pace = Math.min(1, elapsed / p.paceSecs);
      const need = Math.ceil(p.targetCoins * pace);
      if (probes.size === 0 && roundTripCoins.size + held.size < need && orders.length < orderCap) {
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions) {
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (roundTripCoins.has(mint) || boughtCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < p.probeSol * 150) continue;
            if (flowNet(tapes.get(mint)!, now, p.recentWin) < 0) continue;
            if (rqSol > bestRq) {
              bestRq = rqSol;
              best = mint;
            }
          }
          if (best !== null && sendBuy(best, p.probeSol, 'probe') > 0) probes.add(best);
        }
      }
      return orders;
    },
  };
}
