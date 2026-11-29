// Diamond: snapshot the holders at the round end, share the Diamond bucket by balance, and pay SOL
// in batched transfers, each transaction carrying facet:diamond:<coin>:<round>:<lamports>.
// The plan (who gets what, in which batch) is frozen and saved before anything is sent, and each
// batch is tracked by its signature, so a restart resumes the same plan and never pays twice.
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { connection, memoIx, buildTx, computeIxs, sendTracked, latestBlockhash, txSize, TX_LIMIT } from "./chain.js";
import { bucket, takeFrom, addTo, big } from "./state.js";
import { Rules, config, BURN_ADDRESS, VAULT_AUTHORITIES } from "../config.js";
import { log, warn } from "./log.js";

const RENT_EXEMPT_MIN = 890_880n; // a new system account needs at least this much
const MAX_BATCH_ATTEMPTS = 5;

// Token accounts of a mint: Helius DAS when a key is set, otherwise a filtered program scan.
export async function holders(mint) {
  if (config.heliusKey) {
    const out = [];
    let cursor;
    for (let page = 0; page < 200; page++) {
      const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${config.heliusKey}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "facet", method: "getTokenAccounts", params: { mint, limit: 1000, ...(cursor ? { cursor } : {}) } })
      });
      const j = await r.json();
      if (j.error) throw new Error("helius: " + j.error.message);
      const list = (j.result && j.result.token_accounts) || [];
      for (const a of list) out.push({ account: a.address, owner: a.owner, amount: String(a.amount), frozen: !!a.frozen });
      cursor = j.result && j.result.cursor;
      if (!cursor || !list.length) break;
    }
    return out;
  }
  const res = await connection.getParsedProgramAccounts(TOKEN_PROGRAM_ID, {
    commitment: "confirmed",
    filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: mint } }]
  });
  return res.map(r => {
    const info = r.account.data.parsed.info;
    return { account: r.pubkey.toBase58(), owner: info.owner, amount: info.tokenAmount.amount, frozen: info.state === "frozen" };
  });
}

export function exclusionsFor(pool, keeper) {
  return new Set([
    ...VAULT_AUTHORITIES, BURN_ADDRESS, keeper.toBase58(), pool.id, pool.vaultA, pool.vaultB,
    ...config.excludeOwners
  ]);
}

// Split payouts into batches that fit one transaction (about 20 transfers each).
// Each batch also stays under the per-transaction cap.
export function batchPayouts(payouts, payer, coin, round, capPerTx = config.maxLamportsPerTx) {
  const batches = [];
  let i = 0;
  while (i < payouts.length) {
    let n = Math.min(config.diamondBatch, payouts.length - i);
    for (; n > 0; n--) {
      const slice = payouts.slice(i, i + n);
      if (n > 1 && slice.reduce((s, p) => s + BigInt(p.lamports), 0n) > capPerTx) continue;
      const tx = diamondTx(payer, slice, coin, round, "11111111111111111111111111111111");
      if (txSize(tx) <= TX_LIMIT) break;
    }
    if (n === 0) throw new Error("a single transfer does not fit a transaction");
    batches.push({ wallets: payouts.slice(i, i + n).map(p => ({ owner: p.owner, lamports: p.lamports.toString() })) });
    i += n;
  }
  return batches;
}

function diamondTx(payer, wallets, coin, round, blockhash) {
  const total = wallets.reduce((s, w) => s + BigInt(w.lamports), 0n);
  const instructions = [
    ...computeIxs(80_000 + 1_000 * wallets.length, 20_000), // the memo alone costs ~30k CU
    ...wallets.map(w => SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(w.owner), lamports: BigInt(w.lamports) })),
    memoIx(Rules.memo.diamond(coin, round, total))
  ];
  return buildTx({ payer, instructions, blockhash });
}

/**
 * Plan the Diamond payout of `round` for one coin. Returns the plan (stored in `slot`).
 * The bucket is debited by the planned total when the plan is saved; whatever is not paid
 * (dust, rounding, unfunded wallets) stays in the bucket for the next round.
 */
export async function planDiamond({ state, save, wallet, pool, price, round, slot, limit }) {
  const b = bucket(state, pool.mint);
  let available = big(b.diamond);
  if (available > limit) available = limit;
  const minBalance = Rules.minBalanceRaw(price, config.rule);
  if (minBalance === null) throw new Error("no price for the minimum balance");
  const accounts = await holders(pool.mint);
  const excluded = exclusionsFor(pool, wallet.publicKey);
  const res = Rules.diamondShares({
    bucket: available,
    balances: accounts.filter(a => !a.frozen).map(a => ({ owner: a.owner, amount: a.amount })),
    excluded, minBalance, rule: config.rule
  });
  // wallets that do not exist yet can only receive a rent-exempt amount
  const payouts = [];
  for (let i = 0; i < res.payouts.length; i += 100) {
    const chunk = res.payouts.slice(i, i + 100);
    const infos = await connection.getMultipleAccountsInfo(chunk.map(p => new PublicKey(p.owner)), "confirmed");
    chunk.forEach((p, j) => {
      if (p.lamports > config.maxLamportsPerTx) { warn(`diamond ${pool.mint}: ${p.owner} share ${Rules.formatSol(p.lamports)} SOL is over MAX_SOL_PER_TX, carried`); return; }
      if (infos[j] || p.lamports >= RENT_EXEMPT_MIN) payouts.push(p);
    });
  }
  const total = payouts.reduce((s, p) => s + p.lamports, 0n);
  slot.plan = {
    snapshotAt: Date.now(), price, minBalance: minBalance.toString(), holders: accounts.length,
    eligible: res.eligible, total: total.toString(),
    batches: batchPayouts(payouts, wallet.publicKey, pool.mint, round)
  };
  slot.status = "planned";
  takeFrom(b, "diamond", total);
  save(); // plan and debit together
  log(`diamond ${pool.mint} round ${round}: ${payouts.length} wallets, ${Rules.formatSol(total)} SOL, ${slot.plan.batches.length} tx, carry ${Rules.formatSol(big(b.diamond))} SOL`);
  return slot.plan;
}

export async function payDiamond({ state, save, wallet, pool, round, slot, onAction }) {
  const paid = new Set(slot.paid || []);
  let dry = false, incomplete = false;
  for (const [k, batch] of slot.plan.batches.entries()) {
    if (batch.status === "confirmed" || batch.status === "skipped") continue;
    // never pay a wallet twice in a round, even if a plan were edited by hand
    batch.wallets = batch.wallets.filter(w => !paid.has(w.owner) || batch.sig);
    if (!batch.wallets.length) { batch.status = "skipped"; save(); continue; }
    if ((batch.attempts || 0) >= MAX_BATCH_ATTEMPTS) {
      // give up on this batch: its lamports go back to the bucket for the next round
      const back = batch.wallets.reduce((s, w) => s + BigInt(w.lamports), 0n);
      addTo(bucket(state, pool.mint), "diamond", back);
      batch.status = "skipped"; save();
      warn(`diamond ${pool.mint} round ${round} batch ${k}: skipped after ${batch.attempts} attempts, ${Rules.formatSol(back)} SOL returned`);
      continue;
    }
    let outcome;
    try {
      outcome = await sendTracked({
        record: batch, save, wallet, label: `diamond ${pool.mint} r${round} b${k}`,
        build: async () => {
          const { blockhash, lastValidBlockHeight } = await latestBlockhash();
          return { tx: diamondTx(wallet.publicKey, batch.wallets, pool.mint, round, blockhash), lastValidBlockHeight };
        }
      });
    } catch (e) {
      batch.attempts = (batch.attempts || 0) + 1; save();
      warn(`diamond batch ${k}: ${e.message}`, e.logs || "");
      incomplete = true;
      continue;
    }
    if (outcome === "confirmed") {
      for (const w of batch.wallets) paid.add(w.owner);
      slot.paid = [...paid];
      const lamports = batch.wallets.reduce((s, w) => s + BigInt(w.lamports), 0n).toString();
      onAction({ sig: batch.sig, blockTime: Math.floor(Date.now() / 1000), kind: "diamond", coin: pool.mint, round, lamports, wallets: batch.wallets.length });
      save();
    }
    if (outcome === "dry") { dry = true; continue; }
    if (outcome === "pending" || outcome === "retry") return outcome;
  }
  if (incomplete) return "retry";
  if (dry) return "dry";
  slot.status = "done"; save();
  return "done";
}
