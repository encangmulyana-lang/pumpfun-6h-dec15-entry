// Momentum-survivor paper bot for the Pump.fun 6H replay.
//
// Idea: most new bonding curves die within minutes, so this bot never snipes a
// launch. It waits until a coin has already survived a few minutes, pulled in
// several SOL of real reserve and dozens of trades from many distinct buyers,
// and is still drifting up over the last ~75 slots without heavy sell flow or
// one whale dominating the tape. Only then does it buy, sized by the harness
// cap (1% of real reserve, at most 0.10 SOL). Exits are mechanical: take
// profit, stop loss, a trailing stop once a move is real, a stall/time stop,
// and an exit when fresh sell flow overwhelms buy flow.
//
// The guardrail needs round trips of at least 0.01 SOL on at least 20 coins.
// A selective core may not reach that in a quiet 6 hours, so a pace check
// compares committed distinct coins against elapsed slots; when behind pace,
// a relaxed "filler" entry at near-minimum size (0.012-0.018 SOL) with faster
// exits keeps the gate reachable without risking core size on weaker coins.
// Each mint is traded at most once, so every fill adds a distinct coin.
//
// Everything is deterministic: candidates are scored, then sorted by score
// and mint, and no randomness, clock, or network is used.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
// Price of a fresh curve: 30 SOL virtual over 1.073e15 raw tokens.
const INIT_PRICE = 30e9 / 1_073_000_000_000_000;

// Core entry (the survivor filter).
const CORE = {
  minAgeSlots: 200,
  maxAgeSlots: 2_500,
  minRealSol: 2,
  maxRealSol: 25,
  minBuyers: 15,
  minTrades: 70,
  minPriceX: 1.2,
  maxPriceX: 4,
  momSlots: 75,
  minMom: 0.05,
  maxMom: 0.6,
  minBuyVolSol: 0.8,
  maxSellFrac: 0.25,
  minRecentBuyers: 4,
  maxWhaleShare: 0.35,
  maxStakeSol: 0.1,
  minStakeSol: 0.02,
};

// Filler entry (gate insurance, small size, looser filter).
const FILLER = {
  minAgeSlots: 60,
  maxAgeSlots: 4_000,
  minRealSol: 1.2,
  maxRealSol: 30,
  minBuyers: 6,
  minTrades: 18,
  minPriceX: 1.05,
  maxPriceX: 5,
  momSlots: 75,
  minMom: 0,
  maxMom: 0.9,
  minBuyVolSol: 0.25,
  maxSellFrac: 0.6,
  minRecentBuyers: 3,
  maxWhaleShare: 0.6,
  maxStakeSol: 0.018,
  minStakeSol: 0.012,
};

type Kind = 'core' | 'filler';

interface Tick {
  slot: number;
  price: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  createSlot: number;
  creator: string | null;
  creatorSold: boolean;
  trades: number;
  buyers: Set<string>;
  ticks: Tick[];
  price: number;
  realSol: number;
  lastSlot: number;
  complete: boolean;
}

interface Held {
  kind: Kind;
  entryPrice: number;
  entrySlot: number;
  peak: number;
  stakeSol: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const attempted = new Set<string>(); // mints we have ever sent a buy for
const roundTripped = new Set<string>(); // mints with a filled sell
let firstSlot: number | null = null;
let realizedSol = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createSlot: slot,
      creator: null,
      creatorSold: false,
      trades: 0,
      buyers: new Set(),
      ticks: [],
      price: 0,
      realSol: 0,
      lastSlot: slot,
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

interface WindowStats {
  mom: number;
  buyVol: number;
  sellVol: number;
  recentBuyers: number;
  whaleShare: number;
}

function windowStats(c: Coin, slot: number, momSlots: number): WindowStats | null {
  let pastPrice = 0;
  let buyVol = 0;
  let sellVol = 0;
  let biggestBuy = 0;
  const recentBuyers = new Set<string>();
  for (const t of c.ticks) {
    if (t.slot <= slot - momSlots) {
      pastPrice = t.price;
      continue;
    }
    if (t.isBuy) {
      buyVol += t.sol;
      if (t.sol > biggestBuy) biggestBuy = t.sol;
      recentBuyers.add(t.user);
    } else {
      sellVol += t.sol;
    }
  }
  if (pastPrice <= 0 || c.price <= 0) return null;
  return {
    mom: c.price / pastPrice - 1,
    buyVol,
    sellVol,
    recentBuyers: recentBuyers.size,
    whaleShare: buyVol > 0 ? biggestBuy / buyVol : 1,
  };
}

function passes(c: Coin, slot: number, cfg: typeof CORE): WindowStats | null {
  const age = slot - c.createSlot;
  if (age < cfg.minAgeSlots || age > cfg.maxAgeSlots) return null;
  if (c.complete || c.creatorSold) return null;
  if (c.realSol < cfg.minRealSol || c.realSol > cfg.maxRealSol) return null;
  if (c.buyers.size < cfg.minBuyers || c.trades < cfg.minTrades) return null;
  const priceX = c.price / INIT_PRICE;
  if (priceX < cfg.minPriceX || priceX > cfg.maxPriceX) return null;
  const w = windowStats(c, slot, cfg.momSlots);
  if (!w) return null;
  if (w.mom < cfg.minMom || w.mom > cfg.maxMom) return null;
  if (w.buyVol < cfg.minBuyVolSol) return null;
  if (w.sellVol > w.buyVol * cfg.maxSellFrac) return null;
  if (w.recentBuyers < cfg.minRecentBuyers) return null;
  if (w.whaleShare > cfg.maxWhaleShare) return null;
  return w;
}

function exitReason(h: Held, c: Coin | undefined, slot: number): boolean {
  if (!c || c.price <= 0) return slot - h.entrySlot > 2_000;
  if (c.complete) return true;
  const r = c.price / h.entryPrice;
  const age = slot - h.entrySlot;
  const core = h.kind === 'core';
  if (r >= (core ? 1.6 : 1.18)) return true; // take profit
  if (r <= (core ? 0.92 : 0.94)) return true; // stop loss (tight: fees make recovery hard)
  if (h.peak / h.entryPrice >= 1.2 && c.price <= h.peak * 0.88) return true; // trailing
  if (age >= (core ? 1_600 : 500)) return true; // time stop
  if (age >= 400 && r < 1.03) return true; // stall: momentum did not follow through
  if (slot - c.lastSlot >= 600 && age >= 100) return true; // tape went quiet
  if (age > 20) {
    // Fresh sell pressure: sells overwhelming buys over the last ~50 slots.
    let bv = 0;
    let sv = 0;
    for (const t of c.ticks) {
      if (t.slot < slot - 50) continue;
      if (t.isBuy) bv += t.sol;
      else sv += t.sol;
    }
    if (sv > 0.5 && sv > bv * 0.8) return true;
  }
  return false;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    // Fold fills into position bookkeeping.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        // A rejected/failed buy never became a position; drop the placeholder.
        if (f.side === 'buy' && !state.positions.has(f.mint)) held.delete(f.mint);
        continue;
      }
      const quoteSol = Number(BigInt(f.quote_lamports)) / SOL;
      const tokens = Number(BigInt(f.token_amount));
      if (f.side === 'buy' && tokens > 0) {
        const prev = held.get(f.mint);
        held.set(f.mint, {
          kind: prev?.kind ?? 'core',
          entryPrice: Number(BigInt(f.quote_lamports)) / tokens,
          entrySlot: slot,
          peak: Number(BigInt(f.quote_lamports)) / tokens,
          stakeSol: quoteSol,
        });
      } else if (f.side === 'sell') {
        const h = held.get(f.mint);
        if (h) realizedSol += quoteSol - h.stakeSol;
        held.delete(f.mint);
        roundTripped.add(f.mint);
      }
    }

    // Fold events into coin tape.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coinFor(e.mint, e.slot);
      c.lastSlot = e.slot;
      if (e.event === 'CreateEvent') {
        c.createSlot = e.slot;
        c.creator = e.creator;
        c.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      } else {
        c.trades += 1;
        c.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (e.is_buy) c.buyers.add(e.user);
        if (e.creator && e.user === e.creator && !e.is_buy) c.creatorSold = true;
        c.ticks.push({
          slot: e.slot,
          price: c.price,
          sol: Number(BigInt(e.sol_amount)) / SOL,
          isBuy: e.is_buy,
          user: e.user,
        });
        // Keep roughly the last 700 slots of tape; momentum needs 75.
        while (c.ticks.length > 0 && c.ticks[0].slot < slot - 700) c.ticks.shift();
        if (c.ticks.length > 600) c.ticks.splice(0, c.ticks.length - 600);
        touched.add(e.mint);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Exits first: freeing a slot matters more than a new entry.
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) continue;
      const c = coins.get(mint);
      if (c && c.price > h.peak) h.peak = c.price;
      if (exitReason(h, c, slot)) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2_500 });
        pendingMints.add(mint);
      }
    }

    // Pace check for the 20-coin guardrail over a ~6h window (~54k slots).
    const elapsed = slot - firstSlot;
    const committed = new Set<string>([...roundTripped, ...held.keys()]);
    for (const p of state.pending.values()) if (p.order.side === 'buy') committed.add(p.order.mint);
    const paceTarget = Math.min(26, (elapsed / 50_000) * 26);
    const behindPace = committed.size + 2 < paceTarget;
    const lateAndShort = elapsed > 32_000 && committed.size < 26;

    // Entries from coins that traded in this batch.
    interface Candidate {
      mint: string;
      kind: Kind;
      score: number;
      stakeLamports: bigint;
    }
    const candidates: Candidate[] = [];
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    // Orders already queued this batch (sells) also pay the tx fee.
    freeCash -= txFee * BigInt(orders.length);

    for (const mint of touched) {
      if (attempted.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
      const c = coins.get(mint);
      if (!c) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      let kind: Kind | null = null;
      let w: WindowStats | null = null;
      if (realizedSol > -0.35) {
        w = passes(c, slot, CORE);
        if (w && capSol >= CORE.minStakeSol) kind = 'core';
      }
      if (!kind && (behindPace || lateAndShort)) {
        w = passes(c, slot, FILLER);
        if (w && capSol >= FILLER.minStakeSol) kind = 'filler';
      }
      if (!kind || !w) continue;
      const cfg = kind === 'core' ? CORE : FILLER;
      const stakeSol = Math.min(capSol, cfg.maxStakeSol);
      if (stakeSol < cfg.minStakeSol) continue;
      const score =
        (kind === 'core' ? 100 : 0) +
        w.mom * 40 +
        Math.min(c.buyers.size, 80) / 4 +
        Math.min(w.buyVol, 5) -
        w.whaleShare * 5;
      candidates.push({
        mint,
        kind,
        score,
        stakeLamports: BigInt(Math.floor(stakeSol * SOL)),
      });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const cand of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      // Fillers must not crowd out core survivors: keep two slots in reserve
      // unless the gate is genuinely at risk late in the window.
      if (cand.kind === 'filler' && slotsFree < 3 && !lateAndShort) continue;
      if (freeCash < cand.stakeLamports + txFee) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.stakeLamports,
        max_slippage_bps: 1_500,
      });
      attempted.add(cand.mint);
      // Remember the kind so the fill handler keeps the right exit profile.
      held.set(cand.mint, {
        kind: cand.kind,
        entryPrice: coins.get(cand.mint)?.price ?? INIT_PRICE,
        entrySlot: slot,
        peak: coins.get(cand.mint)?.price ?? INIT_PRICE,
        stakeSol: Number(cand.stakeLamports) / SOL,
      });
      freeCash -= cand.stakeLamports + txFee;
      slotsFree -= 1;
    }

    return orders;
  },
});
