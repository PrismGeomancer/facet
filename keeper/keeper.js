// Facet keeper: runs the published rule for every coin on the Facet platform.
//   collect  claim each pool's platform fee and cut it 40 / 30 / 30 into the coin's buckets
//   round    at 00/06/12/18 UTC: snapshot, pay Diamond in SOL, buy and burn with Triangle
//   shield   every 60 s: at 30% under the 24h high, spend up to 20% of the reserve on a buy and burn
// Dry run (simulate, send nothing) unless LIVE=1; --dry forces it; --once runs one pass and exits.
import { connection, loadWallet } from "./lib/chain.js";
import * as S from "./lib/state.js";
import { platformPools, livePrice, candleHigh, migratedPair } from "./lib/market.js";
import { collectFees, reportPlatformVault } from "./lib/collect.js";
import { planDiamond, payDiamond } from "./lib/diamond.js";
import { buyAndBurn } from "./lib/buyburn.js";
import { Rules, config, DRY, ONCE } from "./config.js";
import { log, warn } from "./lib/log.js";

const wallet = loadWallet();
const state = S.load();
const save = S.saver(state);
const startedAt = config.startedAt || state.startedAt || new Date().toISOString();
if (state.startedAt !== startedAt) { state.startedAt = startedAt; save(); }
const { big } = S;

log(`keeper ${wallet.publicKey.toBase58()} · ${DRY ? "DRY RUN (nothing is sent)" : "LIVE"} · platform ${config.platformConfig || "(not set)"} · startedAt ${startedAt}`);
if (!config.platformConfig) warn("PLATFORM_CONFIG is empty: run createPlatformConfig.js first");

function onAction(a) {
  state.actions.push(a);
  save();
  if (!DRY) S.writeAtomic(config.ledgerPath, { updatedAt: new Date().toISOString(), keeper: wallet.publicKey.toBase58(), startedAt, actions: state.actions });
}

function roundSlot(round) {
  if (!state.rounds[round]) state.rounds[round] = { closesAt: Rules.roundCloseTime(round, startedAt, config.rule), spent: "0", coins: {} };
  return state.rounds[round];
}
const budgetLeft = rd => { const left = config.maxLamportsPerRound - big(rd.spent); return left > 0n ? left : 0n; };
const spend = (rd, x) => { rd.spent = (big(rd.spent) + BigInt(x)).toString(); };

async function spendable(x) {
  const bal = BigInt(await connection.getBalance(wallet.publicKey, "confirmed"));
  return bal - config.feeReserveLamports >= x;
}

/* ---------------- round end ---------------- */
async function roundEnd(round, pools) {
  const rd = roundSlot(round);
  let finished = true;
  for (const pool of pools) {
    const c = rd.coins[pool.mint] || (rd.coins[pool.mint] = { diamond: {}, triangle: {} });
    const b = S.bucket(state, pool.mint);

    // Diamond
    if (c.diamond.status !== "done") {
      try {
        if (!c.diamond.plan) {
          if (big(b.diamond) === 0n) { c.diamond.status = "done"; save(); }
          else if (pool.status === 1) { finished = false; log(`diamond ${pool.mint}: pool is migrating, next pass`); }
          else {
            const p = await livePrice(pool);
            if (!(p.price > 0) || Date.now() - p.at > config.rule.priceMaxAgeSec * 1000) throw new Error("no fresh price");
            await planDiamond({ state, save, wallet, pool, price: p.price, round, slot: c.diamond, limit: budgetLeft(rd) });
            spend(rd, c.diamond.plan.total); save();
          }
        }
        if (c.diamond.plan) {
          const open = c.diamond.plan.batches.filter(x => x.status !== "confirmed" && x.status !== "skipped");
          const owed = open.reduce((s, x) => s + x.wallets.reduce((t, w) => t + BigInt(w.lamports), 0n), 0n);
          if (owed > 0n && !open.some(x => x.status === "sent") && !(await spendable(owed))) {
            warn(`diamond ${pool.mint}: wallet balance is below the planned payout, waiting`); finished = false;
          } else {
            const out = await payDiamond({ state, save, wallet, pool, round, slot: c.diamond, onAction });
            if (out !== "done") finished = false;
          }
        }
      } catch (e) { finished = false; warn(`diamond ${pool.mint}: ${e.message}`, e.logs || ""); }
    }

    // Triangle
    if (c.triangle.status !== "done") {
      try {
        let amount = c.triangle.spend ? BigInt(c.triangle.spend) : big(b.triangle);
        if (!c.triangle.spend) {
          if (amount > config.maxLamportsPerTx) amount = config.maxLamportsPerTx;
          if (amount > budgetLeft(rd)) amount = budgetLeft(rd);
        }
        if (amount <= 0n) { c.triangle.status = "done"; save(); }
        else if (pool.status === 1) finished = false;
        else if (c.triangle.status !== "sent" && !(await spendable(amount))) { finished = false; warn(`triangle ${pool.mint}: wallet balance too low`); }
        else {
          const out = await buyAndBurn({ wallet, pool, spend: amount, kind: "burn", rec: c.triangle, save, onAction });
          if (out === "confirmed") {
            if (!c.triangle.debited) { S.takeFrom(b, "triangle", BigInt(c.triangle.spend)); spend(rd, c.triangle.spend); c.triangle.debited = true; }
            c.triangle.status = "done"; save();
          } else finished = false;
        }
      } catch (e) { finished = false; warn(`triangle ${pool.mint}: ${e.message}`, e.logs || ""); }
    }
  }
  if (finished && !DRY) { state.lastRoundDone = round; save(); log(`round ${round} done`); }
  return finished;
}

/* ---------------- shield ---------------- */
const highCache = new Map(); // coin -> { t, high }
async function shieldPass(pools) {
  const now = Date.now();
  const rd = roundSlot(Rules.roundAt(now, startedAt, config.rule));
  for (const pool of pools) {
    if (pool.status === 1) continue;
    const sh = state.shield[pool.mint] || (state.shield[pool.mint] = { lastBuyAt: null });
    const b = S.bucket(state, pool.mint);
    try {
      // a buy in flight from an earlier pass: finish it, or drop it if it expired (the dip may be over)
      if (sh.current) {
        if (sh.current.status === "sent" || sh.current.status === "confirmed") {
          const out = await buyAndBurn({ wallet, pool, spend: BigInt(sh.current.spend), kind: "shield", rec: sh.current, save, onAction, rebuild: false });
          if (out === "confirmed") settleShield(sh, b, rd, pool);
          else if (out === "pending") continue;
        }
        if (sh.current) { sh.current = null; save(); }
        continue;
      }
      const p = await livePrice(pool);
      if (!(p.price > 0)) continue;
      const samples = state.prices[pool.mint] || (state.prices[pool.mint] = []);
      samples.push([p.at, p.price]);
      let hc = highCache.get(pool.mint);
      if (!hc || now - hc.t > 10 * 60e3) {
        hc = { t: now, high: await candleHigh(pool, pool.status === 2 ? await migratedPair(pool.mint) : null) };
        highCache.set(pool.mint, hc);
      }
      const high = Math.max(p.price, hc.high || 0, ...samples.filter(([t]) => now - t <= 86400e3).map(([, v]) => v));
      const cap = config.maxLamportsPerTx < budgetLeft(rd) ? config.maxLamportsPerTx : budgetLeft(rd);
      const d = Rules.shieldDecision({ price: p.price, high24h: high, priceAt: p.at, now: Date.now(), reserve: big(b.shield), lastBuyAt: sh.lastBuyAt, capLamports: cap, rule: config.rule });
      if (!d.act) continue;
      log(`shield ${pool.mint}: ${Rules.pctFromHigh(p.price, high).toFixed(1)}% from the 24h high, reserve ${Rules.formatSol(big(b.shield))} SOL, spending ${Rules.formatSol(d.spend)} SOL`);
      if (!(await spendable(d.spend))) { warn(`shield ${pool.mint}: wallet balance too low`); continue; }
      sh.current = { spend: d.spend.toString() };
      save();
      const out = await buyAndBurn({ wallet, pool, spend: d.spend, kind: "shield", rec: sh.current, save, onAction });
      if (out === "confirmed") settleShield(sh, b, rd, pool);
      else if (out === "dry") { sh.current = null; save(); }
    } catch (e) { warn(`shield ${pool.mint}: ${e.message}`, e.logs || ""); }
  }
  save();
}
function settleShield(sh, b, rd, pool) {
  if (!sh.current.debited) { S.takeFrom(b, "shield", BigInt(sh.current.spend)); spend(rd, sh.current.spend); sh.current.debited = true; }
  sh.lastBuyAt = Date.now();
  sh.history = (sh.history || []).concat({ sig: sh.current.sig, spend: sh.current.spend, at: sh.lastBuyAt }).slice(-50);
  sh.current = null;
  save();
  log(`shield ${pool.mint}: bought and burned`);
}

/* ---------------- loop ---------------- */
let lastCollect = 0;
async function pass() {
  const now = Date.now();
  const pools = await platformPools();
  if (!pools.length) log("no coins on the platform yet");
  const closed = Rules.closedRoundAt(now, startedAt, config.rule);
  const roundDue = closed >= 1 && (state.lastRoundDone || 0) < closed;
  if (roundDue || now - lastCollect > 60 * 60e3) {
    await collectFees({ state, save, wallet, pools });
    await reportPlatformVault(config.platformConfig);
    lastCollect = now;
  }
  if (roundDue) await roundEnd(closed, pools);
  await shieldPass(pools);
  S.prune(state, now);
  save();
}

async function main() {
  for (;;) {
    try { await pass(); } catch (e) { warn("pass failed:", e.message); }
    if (ONCE) break;
    // wake at the next round boundary (plus a moment), or in 60 s for the Shield, whichever is first
    const toBoundary = Rules.msUntilClose(Date.now(), config.rule) + 2000;
    await new Promise(r => setTimeout(r, Math.min(config.shieldIntervalMs, toBoundary)));
  }
}

main();
