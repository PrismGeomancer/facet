// Test helper: rehearse one round boundary with live mainnet reads and nothing sent.
// It treats an existing LaunchLab coin as if it were a Facet coin, credits a recorded fee to its
// buckets, then runs the real snapshot, Diamond plan, Diamond batches, Triangle buy-and-burn and the
// Shield decision. Transactions are built and simulated only (always a dry run).
//   FIXTURE_MINT    the coin to rehearse with (default: a LaunchLab coin on mainnet)
//   FIXTURE_FEE_SOL the fee to pretend was claimed (default 1)
//   FIXTURE_PAYER   a funded address used as the simulated fee payer (no key needed);
//                   without it, transactions are built and size-checked but not simulated
process.env.LIVE = "";
const PAYER = process.env.FIXTURE_PAYER || "";
process.env.KEEPER_PUBKEY = PAYER || "11111111111111111111111111111112";
delete process.env.KEEPER_SECRET_KEY; delete process.env.KEEPER_KEYPAIR_PATH;

const path = await import("node:path");
const fs = await import("node:fs");
const { config, Rules, WSOL } = await import("./config.js");
config.stateDir = path.join(config.stateDir, "fixture");
fs.rmSync(config.stateDir, { recursive: true, force: true });

const { PublicKey } = await import("@solana/web3.js");
const { LAUNCHPAD_PROGRAM, getPdaLaunchpadPoolId } = await import("@raydium-io/raydium-sdk-v2");
const { loadWallet } = await import("./lib/chain.js");
const S = await import("./lib/state.js");
const { readPools, livePrice, candleHigh } = await import("./lib/market.js");
const { planDiamond, payDiamond, holders, exclusionsFor } = await import("./lib/diamond.js");
const { buyAndBurn } = await import("./lib/buyburn.js");
const { log } = await import("./lib/log.js");

const MINT = process.env.FIXTURE_MINT || "j7rb8j5kTsv1imzHGn5Vqf5tJKxvjVTCwED6JHKmeme";
const FEE = BigInt(Math.round(Number(process.env.FIXTURE_FEE_SOL || 1) * 1e9));
const wallet = loadWallet();
const state = S.load();
const save = S.saver(state);

const poolId = getPdaLaunchpadPoolId(LAUNCHPAD_PROGRAM, new PublicKey(MINT), new PublicKey(WSOL)).publicKey.toBase58();
const [pool] = await readPools([poolId]);
if (!pool) throw new Error("pool not found for " + MINT);
log(`fixture coin ${MINT} · pool ${pool.id} · status ${pool.status} · curve price ${pool.price.toExponential(4)} SOL`);

// a round boundary: started 7 hours ago, so round 1 has just closed
const now = Date.now();
const startedAt = new Date(Rules.lastBoundary(now) - 7 * 3600e3 + 60e3).toISOString();
const round = Rules.closedRoundAt(now, startedAt);
log(`startedAt ${startedAt} · closed round ${round} at ${new Date(Rules.roundCloseTime(round, startedAt)).toISOString()}`);

// recorded fee -> buckets
const s = Rules.splitFee(FEE);
const b = S.bucket(state, MINT);
S.addTo(b, "diamond", s.diamond); S.addTo(b, "shield", s.shield); S.addTo(b, "triangle", s.triangle);
save();
log(`fixture fee ${Rules.formatSol(FEE)} SOL -> diamond ${Rules.formatSol(s.diamond)} / shield ${Rules.formatSol(s.shield)} / triangle ${Rules.formatSol(s.triangle)}`);

const actions = [];
const onAction = a => actions.push(a);

// snapshot facts
const accts = await holders(MINT);
const excl = exclusionsFor(pool, wallet.publicKey);
log(`snapshot: ${accts.length} token accounts, ${accts.filter(a => excl.has(a.owner)).length} excluded (vaults, burn, keeper)`);

// Diamond
const p = await livePrice(pool);
const slot = {};
await planDiamond({ state, save, wallet, pool, price: p.price, round, slot, limit: config.maxLamportsPerRound });
log(`min balance ${Rules.formatTokens(BigInt(slot.plan.minBalance), pool.decimals)} tokens (0.1 SOL at ${p.price.toExponential(4)}) · ${slot.plan.eligible} eligible · ${slot.plan.batches.reduce((n, x) => n + x.wallets.length, 0)} paid`);
for (const [k, bt] of slot.plan.batches.entries()) {
  const total = bt.wallets.reduce((t, w) => t + BigInt(w.lamports), 0n);
  log(`  batch ${k}: ${bt.wallets.length} transfers · memo ${Rules.memo.diamond(MINT, round, total)}`);
}
if (PAYER) log(`diamond simulation: ${await payDiamond({ state, save, wallet, pool, round, slot, onAction })}`);

// Triangle
if (PAYER) {
  const rec = {};
  const out = await buyAndBurn({ wallet, pool, spend: S.big(b.triangle), kind: "burn", rec, save, onAction }).catch(e => { log("triangle:", e.message, e.logs || ""); return "error"; });
  log(`triangle simulation: ${out} · memo ${Rules.memo.burn(MINT, S.big(b.triangle))}`);
}

// Shield decision with the live price and the 24h high
const high = Math.max(p.price, (await candleHigh(pool, null)) || 0);
const d = Rules.shieldDecision({ price: p.price, high24h: high, priceAt: p.at, now: Date.now(), reserve: S.big(b.shield), lastBuyAt: null, capLamports: config.maxLamportsPerTx });
log(`shield: price ${p.price.toExponential(4)} · 24h high ${high.toExponential(4)} · ${Rules.pctFromHigh(p.price, high).toFixed(1)}% · decision ${d.act ? "BUY " + Rules.formatSol(d.spend) + " SOL" : d.reason}`);
if (d.act && PAYER) {
  const rec = {};
  const out = await buyAndBurn({ wallet, pool, spend: d.spend, kind: "shield", rec, save, onAction }).catch(e => { log("shield:", e.message, e.logs || ""); return "error"; });
  log(`shield simulation: ${out} · memo ${Rules.memo.shield(MINT, d.spend)}`);
}
log(`buckets after: diamond ${Rules.formatSol(S.big(b.diamond))} (carry) · shield ${Rules.formatSol(S.big(b.shield))} · triangle ${Rules.formatSol(S.big(b.triangle))} (debited only on a confirmed send)`);
log("nothing was sent");
