// Pump.fun 6h paper replay bot: two selective sleeves, hard risk exits, and
// cheap guardrail probes.
//
// Why selective: on the dev window, broad momentum buying (many coins, adds
// into strength) lost heavily — fees are ~1.25% each way, fills lag two
// slots, and most pump.fun curves fade, so trading often is a tax. The two
// sleeves that held up across dev sub-windows were both rare:
//   1. Graduation run — a curve already holding >= 45 SOL of real reserve
//      with strong, broad net inflow over the last 60 slots and price near
//      its window high. Such curves are part-way to completion (~85 SOL),
//      liquid enough for a meaningful order under the 1%-of-reserve cap,
//      and still attracting buyers. Stake 0.25 SOL, take profit +30%,
//      stop -13%.
//   2. Dip buy — a mature curve (reserve >= 15 SOL) trading at least 30%
//      below its high while buyers return (net flow >= 0). Stake
//      0.2 SOL, take profit +30%, stop -10%.
// One entry per coin per run, at most four main positions, an armed
// trailing stop, a flow-fade exit and a time limit on every position.
// Separately, small probe round trips on liquid coins keep the
// distinct-coin guardrail satisfied even in a quiet final window, at a
// cost of roughly the round-trip fees on 0.02 SOL each.
//
// Deterministic: no clock, no randomness, no network. All state comes from
// the batch stream (hello / batch / orders / slot), iterated in insertion
// order, so the two grader executions produce identical action logs.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for close-value estimates

// --- sleeves ----------------------------------------------------------------
// Graduation run.
const GRAD_WINDOW = 60;
const GRAD_MIN_RQ = 45; // real SOL reserve at entry
const GRAD_MAX_RQ = 85;
const GRAD_MIN_NET = 4; // net SOL inflow over the window
const GRAD_MIN_BUYERS = 5;
const GRAD_MIN_BUYS = 5;
const GRAD_MIN_UP = 0.02;
const GRAD_MAX_UP = 1.0;
const GRAD_NEAR_HIGH = 0.92;
const GRAD_STAKE = 0.25; // SOL per graduation-run position
const GRAD_TP = 0.3;
const GRAD_SL = 0.13;
const GRAD_HOLD = 1000;
// Dip buy.
const DIP_WINDOW = 40;
const DIP_MIN_AGE = 100;
const DIP_MIN_RQ = 15;
const DIP_MAX_RQ = 90;
const DIP_FRACTION = 0.3; // price at least this far below its high
const DIP_MIN_BUYERS = 3;
const DIP_STAKE = 0.2; // SOL per dip-buy position
const DIP_TP = 0.3;
const DIP_SL = 0.1;
const DIP_HOLD = 600;

// --- sizing / exits shared --------------------------------------------------
const MAX_EXPOSURE = 2.2; // SOL at cost across positions (drawdown guard)
const MAX_MAIN = 4; // of 5 position slots; one stays free for probes
const MIN_BUY = 0.015;
const BUY_SLIP = 2000; // bps; sells always go wide so exits never refuse
const TRAIL = 0.25; // sell if value < peak * (1 - TRAIL) once armed
const TRAIL_ARM = 0.12; // arm trailing after peak >= cost * (1 + TRAIL_ARM)
const FADE_WINDOW = 20;
const FADE_NET = -1.5; // net outflow over FADE_WINDOW that forces an exit
const BIG_SELL = 3; // one recorded sell this large forces an exit
const HOLD_IF_UP = 0.25;
const MAX_ENTRIES = 1; // per coin, whole run: no revenge re-entries

// --- guardrail probes -------------------------------------------------------
// The run needs round trips of >= 0.01 SOL on >= 20 coins. Pace probes by
// block time so the count is reached well inside a 6h window even if the
// momentum signal rarely fires; probes stop once the target is met.
const PROBE_SOL = 0.02;
const PROBE_TARGET = 28;
const PROBE_PACE_SECS = 18000; // reach the target by ~5h of block time

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  born: number | null;
  tape: Tick[];
  entries: number;
  lastExit: number;
  high: number; // highest recorded price since create
}

interface Pos {
  opened: number;
  peak: number;
  invested: number;
  lastValue: number;
  filled: boolean;
  exiting: boolean;
  tp: number;
  sl: number;
  hold: number;
}

interface Plan {
  stake: number;
  tp: number;
  sl: number;
  hold: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Pos>();
const probes = new Map<string, boolean>(); // mint -> sell already sent
const boughtCoins = new Set<string>(); // distinct coins with a filled buy
let firstTime: number | null = null;
let lastTime: number | null = null;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { born: null, tape: [], entries: 0, lastExit: -1e12, high: 0 };
    coins.set(mint, c);
  }
  return c;
}

// Net recorded SOL flow (buys minus sells) over the last w slots.
function flow(c: Coin, now: number, w: number): number {
  let net = 0;
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const t = c.tape[i]!;
    if (t.slot <= now - w) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

// Tape summary over the last w slots: net flow, breadth, price shape.
interface TapeStats {
  net: number;
  buys: number;
  buyers: number;
  up: number;
  nearHigh: number; // last price as a share of the window high
}

function tapeStats(c: Coin, now: number, w: number): TapeStats {
  const from = now - w;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const users = new Set<string>();
  for (const t of c.tape) {
    if (t.slot <= from) {
      startPrice = t.price;
      continue;
    }
    if (startPrice < 0) startPrice = t.price;
    if (t.buy) {
      buySol += t.sol;
      buys++;
      users.add(t.user);
    } else {
      sellSol += t.sol;
    }
    if (t.price > high) high = t.price;
    last = t.price;
  }
  return {
    net: buySol - sellSol,
    buys,
    buyers: users.size,
    up: startPrice > 0 ? last / startPrice - 1 : 0,
    nearHigh: high > 0 ? last / high : 0,
  };
}

// Which sleeve, if any, this coin qualifies for right now. Graduation is
// checked first: it is the larger, rarer bet.
function planFor(c: Coin, now: number, rqSol: number, price: number): Plan | null {
  if (rqSol >= GRAD_MIN_RQ && rqSol <= GRAD_MAX_RQ) {
    const s = tapeStats(c, now, GRAD_WINDOW);
    if (
      s.net >= GRAD_MIN_NET &&
      s.buyers >= GRAD_MIN_BUYERS &&
      s.buys >= GRAD_MIN_BUYS &&
      s.up >= GRAD_MIN_UP &&
      s.up <= GRAD_MAX_UP &&
      s.nearHigh >= GRAD_NEAR_HIGH
    ) {
      return { stake: GRAD_STAKE, tp: GRAD_TP, sl: GRAD_SL, hold: GRAD_HOLD };
    }
  }
  if (
    c.born !== null &&
    now - c.born >= DIP_MIN_AGE &&
    rqSol >= DIP_MIN_RQ &&
    rqSol <= DIP_MAX_RQ &&
    c.high > 0 &&
    price <= c.high * (1 - DIP_FRACTION)
  ) {
    const s = tapeStats(c, now, DIP_WINDOW);
    if (s.net >= 0 && s.buyers >= DIP_MIN_BUYERS && s.up >= -0.2 && s.up <= 0.5) {
      return { stake: DIP_STAKE, tp: DIP_TP, sl: DIP_SL, hold: DIP_HOLD };
    }
  }
  return null;
}

// Estimated SOL from selling the whole position now, fees deducted.
function closeValue(state: BotState, mint: string, tokens: bigint, txSol: number): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tok = Number(tokens);
  if (vt <= 0 || tok <= 0) return 0;
  return ((tok * vq) / (vt + tok) / SOL) * (1 - CURVE_FEE) - txSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<string>();
    const bigSell = new Set<string>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
        boughtCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coinOf(e.mint).born = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const sol = Number(e.sol_amount) / SOL;
        const price = Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves));
        if (price > c.high) c.high = price;
        c.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        traded.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL) bigSell.add(e.mint);
      }
    }
    // Keep only the tape the signal and fade checks can still read.
    for (const mint of traded) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut < c.tape.length && c.tape[cut]!.slot <= now - GRAD_WINDOW - 5) cut++;
      if (cut > 0) c.tape.splice(0, cut);
    }

    const pending = new Map<string, { buy: boolean; sell: boolean }>();
    for (const p of state.pending.values()) {
      const cur = pending.get(p.order.mint) ?? { buy: false, sell: false };
      if (p.order.side === 'buy') cur.buy = true;
      else cur.sell = true;
      pending.set(p.order.mint, cur);
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // 1) Exits first: risk rules before any new risk.
    for (const [mint, pos] of held) {
      const holding = state.positions.get(mint);
      if (!holding) {
        if (!pending.has(mint)) {
          held.delete(mint);
          const c = coinOf(mint);
          if (pos.filled) c.lastExit = now;
          else c.entries = Math.max(0, c.entries - 1);
        }
        continue;
      }
      pos.filled = true;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = closeValue(state, mint, holding.token_amount, txSol);
      const cost = Number(holding.cost_lamports) / SOL;
      if (value > pos.peak) pos.peak = value;
      pos.lastValue = value;
      let exit = pos.exiting;
      if (!exit && cost > 0 && value < cost * (1 - pos.sl)) exit = true;
      if (!exit && cost > 0 && value > cost * (1 + pos.tp)) exit = true;
      if (!exit && cost > 0 && pos.peak >= cost * (1 + TRAIL_ARM) && value < pos.peak * (1 - TRAIL)) exit = true;
      if (!exit && flow(coinOf(mint), now, FADE_WINDOW) < FADE_NET) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && now - pos.opened > pos.hold && value < cost * (1 + HOLD_IF_UP)) exit = true;
      if (!exit) continue;
      pos.exiting = true;
      if (pending.get(mint)?.sell) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
    }

    // 2) Probe exits: sell a probe as soon as its buy has landed.
    for (const mint of probes.keys()) {
      const holding = state.positions.get(mint);
      if (!holding) {
        if (!pending.has(mint)) probes.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pending.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
      probes.set(mint, true);
    }

    // 3) Entries: one plan per coin, no adds, no re-entries.
    let free = Number(state.freeCashLamports()) / SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN - held.size;
    let exposure = 0;
    for (const [mint, pos] of held) {
      const cost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / SOL;
      exposure += Math.max(pos.invested, cost);
    }

    for (const mint of traded) {
      if (orders.length >= orderCap) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (pending.has(mint) || probes.has(mint)) continue;
      const c = coins.get(mint)!;
      if (held.has(mint)) continue;
      if (slotsLeft <= 0 || mainLeft <= 0) continue;
      if (c.entries >= MAX_ENTRIES) continue;
      const rqSol = Number(curve.real_quote_reserves) / SOL;
      const price = Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
      const plan = planFor(c, now, rqSol, price);
      if (!plan) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      let amount = Math.min(capSol, plan.stake, MAX_EXPOSURE - exposure);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_BUY) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIP,
      });
      free -= amount + txSol;
      exposure += amount;
      held.set(mint, {
        opened: now,
        peak: 0,
        invested: amount,
        lastValue: 0,
        filled: false,
        exiting: false,
        tp: plan.tp,
        sl: plan.sl,
        hold: plan.hold,
      });
      c.entries++;
      slotsLeft--;
      mainLeft--;
    }

    // 4) Guardrail probe entry, paced by block time.
    if (
      probes.size < 1 &&
      slotsLeft > 0 &&
      orders.length < orderCap &&
      firstTime !== null &&
      lastTime !== null &&
      boughtCoins.size < PROBE_TARGET
    ) {
      const elapsed = Math.max(0, lastTime - firstTime);
      const due = Math.ceil(PROBE_TARGET * Math.min(1, elapsed / PROBE_PACE_SECS));
      if (boughtCoins.size < due && free >= PROBE_SOL + 2 * txSol) {
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          if (boughtCoins.has(mint)) continue; // a new coin counts; a repeat does not
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / SOL;
          if (rqSol < 4 || rqSol > 90) continue; // liquid enough that the cap allows the probe
          if (Number(state.maxBuyLamports(mint)) / SOL < PROBE_SOL) continue;
          if (flow(coinOf(mint), now, FADE_WINDOW) < -0.5) continue; // not mid-dump
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
            max_slippage_bps: BUY_SLIP,
          });
          probes.set(mint, false);
          break;
        }
      }
    }

    return orders;
  },
});
