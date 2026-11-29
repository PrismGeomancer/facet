// Collect: what LaunchLab does with the platform fee (checked against the SDK source and mainnet
// transactions): every curve trade transfers the platform's share straight into ONE fee vault per
// platform and quote mint (PDA [platformId, WSOL], owned by the LaunchLab program), inside the trade
// itself. It is claimed for the whole platform with claimVaultPlatformFee, in WSOL.
// So the fee is attributed per coin from the trades: the keeper reads every transaction that
// touches the vault, takes the transfer into the vault, and books it to the pool in that
// transaction. When it claims, the claimed amount is split over the coins by those booked fees,
// then each coin's part is cut 40 / 30 / 30.
// Older pools can still hold a per-pool fee (pool.platformFee); those are claimed per pool.
import { PublicKey } from "@solana/web3.js";
import { createCloseAccountInstruction, getAssociatedTokenAddressSync, NATIVE_MINT } from "@solana/spl-token";
import { TxVersion, LAUNCHPAD_PROGRAM, getPdaPlatformVault } from "@raydium-io/raydium-sdk-v2";
import { connection, sendTracked, buildTx, latestBlockhash, computeIxs } from "./chain.js";
import { raydiumFor } from "./raydium.js";
import { bucket, addTo, big } from "./state.js";
import { Rules, config, DRY } from "../config.js";
import { log, warn } from "./log.js";

const MIN_CLAIM = 1_000_000n; // 0.001 SOL: below this the network fee is not worth it
const COMPUTE_PROGRAM = computeIxs()[0].programId;

export const platformVault = () => getPdaPlatformVault(LAUNCHPAD_PROGRAM, new PublicKey(config.platformConfig), NATIVE_MINT).publicKey;

function vaultState(state) {
  if (!state.vault) state.vault = { cursor: null, entries: {}, unassigned: "0", claims: {} };
  return state.vault;
}

function credit(state, coin, amount) {
  const s = Rules.splitFee(amount, config.rule);
  const b = bucket(state, coin);
  addTo(b, "diamond", s.diamond); addTo(b, "shield", s.shield); addTo(b, "triangle", s.triangle);
  return s;
}

/* ---------- attribution: read the vault's transactions, book each fee to its pool ---------- */
export async function scanVault({ state, save, pools }) {
  if (!config.platformConfig) return;
  const v = vaultState(state);
  const vault = platformVault().toBase58();
  const byPool = new Map(pools.map(p => [p.id, p.mint]));
  // newest first until the cursor, then process oldest first
  const sigs = [];
  let before;
  for (let page = 0; page < 20; page++) {
    const opts = { limit: 1000 };
    if (v.cursor) opts.until = v.cursor;
    if (before) opts.before = before;
    const res = await connection.getSignaturesForAddress(new PublicKey(vault), opts, "confirmed");
    sigs.push(...res);
    if (res.length < 1000) break;
    before = res[res.length - 1].signature;
    if (page === 19) warn("vault scan: more than 20,000 new transactions, the rest next pass");
  }
  sigs.reverse();
  let n = 0;
  const STEP = config.heliusKey || !/mainnet-beta/.test(config.rpc) ? 4 : 2; // the public RPC allows little
  for (let i = 0; i < sigs.length; i += STEP) {
    const chunk = sigs.slice(i, i + STEP);
    let txs;
    try {
      txs = await Promise.all(chunk.map(s => s.err ? null : connection.getParsedTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 })));
    } catch (e) {
      warn(`vault scan paused after ${n} transactions (${e.message.slice(0, 80)}); it resumes from the cursor next pass`);
      return false;
    }
    if (txs.some((t, j) => t === null && !chunk[j].err)) { warn("vault scan: a transaction is not available yet, resuming next pass"); return false; }
    chunk.forEach((s, j) => {
      const tx = txs[j];
      if (tx && tx.meta && !tx.meta.err) {
        const ixs = tx.transaction.message.instructions.concat((tx.meta.innerInstructions || []).flatMap(x => x.instructions));
        const fee = ixs.filter(ix => ix.program === "spl-token" && ix.parsed && (ix.parsed.type === "transfer" || ix.parsed.type === "transferChecked") && ix.parsed.info.destination === vault)
          .reduce((t, ix) => t + BigInt(ix.parsed.info.amount || ix.parsed.info.tokenAmount.amount), 0n);
        if (fee > 0n) {
          const keys = tx.transaction.message.accountKeys.map(k => k.pubkey.toBase58());
          const pool = keys.find(k => byPool.has(k));
          if (pool) {
            const coin = byPool.get(pool);
            (v.entries[coin] = v.entries[coin] || []).push([tx.slot, fee.toString()]);
          } else {
            v.unassigned = (big(v.unassigned) + fee).toString();
            warn(`vault fee ${fee} lamports in ${s.signature} has no known pool; held as unassigned`);
          }
        }
      }
      v.cursor = s.signature;
      n++;
    });
    save();
    await new Promise(r => setTimeout(r, 150));
  }
  if (n) log(`vault scan: ${n} transactions read`);
  return true;
}

const accrued = v => Object.entries(v.entries).reduce((t, [, list]) => t + list.reduce((s, [, a]) => s + BigInt(a), 0n), 0n);

/* ---------- claim the vault, then split what came in ---------- */
export async function collectFees({ state, save, wallet, pools }) {
  if (!config.platformConfig) return;
  const v = vaultState(state);
  await perPoolClaims({ state, save, wallet, pools });
  const caughtUp = await scanVault({ state, save, pools });

  // a claim from before a restart
  for (const [id, rec] of Object.entries(v.claims)) if (!rec.settled && (rec.status === "sent" || rec.status === "confirmed")) await settleVaultClaim({ state, save, wallet, pools, id, rec });

  const vault = platformVault();
  const bal = await connection.getTokenAccountBalance(vault, "confirmed").catch(() => null);
  const inVault = bal ? BigInt(bal.value.amount) : 0n;
  if (inVault < MIN_CLAIM || !caughtUp) return;
  if (Object.values(v.claims).some(c => !c.settled && c.status !== "expired" && c.status !== "failed")) return;

  if (DRY) {
    // rehearsal: book what is attributed as if it had been claimed (dry state only)
    log(`[dry] vault holds ${Rules.formatSol(inVault)} SOL, ${Rules.formatSol(accrued(v))} SOL attributed to coins`);
    for (const [coin, list] of Object.entries(v.entries)) {
      const sum = list.reduce((s, [, a]) => s + BigInt(a), 0n);
      if (sum > 0n) { const s = credit(state, coin, sum); log(`[dry] ${coin}: ${Rules.formatSol(sum)} SOL -> diamond ${Rules.formatSol(s.diamond, 9)} / shield ${Rules.formatSol(s.shield, 9)} / triangle ${Rules.formatSol(s.triangle, 9)}`); }
      v.entries[coin] = [];
    }
    save();
    return;
  }

  const ray = await raydiumFor(wallet);
  const id = String(Date.now());
  const rec = (v.claims[id] = {});
  const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, wallet.publicKey);
  const outcome = await sendTracked({
    record: rec, save, wallet, label: "claim platform fee vault",
    build: async () => {
      const { builder } = await ray.launchpad.claimVaultPlatformFee({
        platformId: new PublicKey(config.platformConfig), mintB: NATIVE_MINT, claimFeeWallet: wallet.publicKey, txVersion: TxVersion.V0
      });
      const { blockhash, lastValidBlockHeight } = await latestBlockhash();
      const instructions = [...computeIxs(200_000, 20_000), ...builder.allInstructions.filter(i => !i.programId.equals(COMPUTE_PROGRAM)),
        createCloseAccountInstruction(wsolAta, wallet.publicKey, wallet.publicKey)];
      return { tx: buildTx({ payer: wallet.publicKey, instructions, blockhash }), lastValidBlockHeight };
    }
  });
  if (outcome === "confirmed") await settleVaultClaim({ state, save, wallet, pools, id, rec });
}

async function settleVaultClaim({ state, save, wallet, pools, id, rec }) {
  const v = vaultState(state);
  if (rec.status === "sent") {
    const st = (await connection.getSignatureStatuses([rec.sig], { searchTransactionHistory: true })).value[0];
    if (!st || st.err || !st.confirmationStatus) return;
    rec.status = "confirmed";
  }
  const tx = await connection.getTransaction(rec.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1 });
  if (!tx || !tx.meta) return;
  const keys = tx.transaction.message.staticAccountKeys || tx.transaction.message.accountKeys;
  const i = keys.findIndex(k => k.equals(wallet.publicKey));
  const claimed = BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]) + BigInt(tx.meta.fee);
  // every trade that landed before the claim must be booked first
  if (!(await scanVault({ state, save, pools }))) return;
  const slot = tx.slot;
  const parts = Object.entries(v.entries).map(([coin, list]) => [coin, list.filter(([s]) => s < slot).reduce((t, [, a]) => t + BigInt(a), 0n)]).filter(([, a]) => a > 0n);
  const sum = parts.reduce((t, [, a]) => t + a, 0n);
  let given = 0n;
  for (const [coin, a] of parts) {
    const share = sum > claimed ? (claimed * a) / sum : a; // never credit more than came in
    credit(state, coin, share);
    given += share;
    v.entries[coin] = v.entries[coin].filter(([s]) => s >= slot);
  }
  if (claimed > given) v.unassigned = (big(v.unassigned) + claimed - given).toString();
  rec.claimed = claimed.toString(); rec.slot = slot; rec.settled = true;
  save(); // credits, cleared entries and "settled" land together
  log(`claimed ${Rules.formatSol(claimed)} SOL from the platform vault: ${parts.length} coins credited ${Rules.formatSol(given)} SOL${claimed > given ? `, ${Rules.formatSol(claimed - given)} SOL unassigned` : ""}`);
  if (big(v.unassigned) > 0n) warn(`unassigned platform fees: ${Rules.formatSol(big(v.unassigned))} SOL (not tied to a Facet coin; not paid out)`);
}

/* ---------- older pools: fee kept in the pool itself ---------- */
async function perPoolClaims({ state, save, wallet, pools }) {
  if (!state.claims) state.claims = {};
  for (const [id, rec] of Object.entries(state.claims)) {
    if (!rec.credited && (rec.status === "sent" || rec.status === "confirmed")) await settlePoolClaim({ state, save, wallet, rec });
  }
  const due = pools.filter(p => p.platformFee >= MIN_CLAIM);
  if (!due.length) return;
  const ray = await raydiumFor(wallet);
  for (const pool of due) {
    if (Object.values(state.claims).some(c => c.pool === pool.id && !c.credited && c.status !== "expired" && c.status !== "failed")) continue;
    if (DRY) { const s = credit(state, pool.mint, pool.platformFee); save(); log(`[dry] pool fee ${pool.mint}: ${Rules.formatSol(pool.platformFee)} SOL -> diamond ${Rules.formatSol(s.diamond, 9)} / shield ${Rules.formatSol(s.shield, 9)} / triangle ${Rules.formatSol(s.triangle, 9)}`); continue; }
    const id = `${pool.id}:${Date.now()}`;
    const rec = (state.claims[id] = { pool: pool.id, coin: pool.mint });
    const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, wallet.publicKey);
    const outcome = await sendTracked({
      record: rec, save, wallet, label: `claim pool fee ${pool.mint}`,
      build: async () => {
        const { builder } = await ray.launchpad.claimPlatformFee({
          platformId: new PublicKey(config.platformConfig), poolId: new PublicKey(pool.id),
          platformClaimFeeWallet: wallet.publicKey, mintB: NATIVE_MINT, vaultB: new PublicKey(pool.vaultB), txVersion: TxVersion.V0
        });
        const { blockhash, lastValidBlockHeight } = await latestBlockhash();
        const instructions = [...computeIxs(200_000, 20_000), ...builder.allInstructions.filter(i => !i.programId.equals(COMPUTE_PROGRAM)),
          createCloseAccountInstruction(wsolAta, wallet.publicKey, wallet.publicKey)];
        return { tx: buildTx({ payer: wallet.publicKey, instructions, blockhash }), lastValidBlockHeight };
      }
    });
    if (outcome === "confirmed") await settlePoolClaim({ state, save, wallet, rec });
  }
}

async function settlePoolClaim({ state, save, wallet, rec }) {
  if (rec.status === "sent") {
    const st = (await connection.getSignatureStatuses([rec.sig], { searchTransactionHistory: true })).value[0];
    if (!st || st.err || !st.confirmationStatus) return;
    rec.status = "confirmed";
  }
  const tx = await connection.getTransaction(rec.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1 });
  if (!tx || !tx.meta) return;
  const keys = tx.transaction.message.staticAccountKeys || tx.transaction.message.accountKeys;
  const i = keys.findIndex(k => k.equals(wallet.publicKey));
  const amount = BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]) + BigInt(tx.meta.fee);
  if (amount > 0n) credit(state, rec.coin, amount);
  rec.amount = amount.toString(); rec.credited = true;
  save();
  log(`claimed ${Rules.formatSol(amount)} SOL from pool ${rec.pool}`);
}

export async function reportPlatformVault() { /* the vault is now claimed and split by collectFees */ }
