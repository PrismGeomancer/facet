// Buy the coin with SOL and burn it. On the curve the buy is a LaunchLab buy; after migration it
// is a Jupiter route. The burn of the guaranteed minimum is in the same transaction as the buy,
// with the memo; anything received above the minimum is burned right after by a second
// transaction with the same memo kind and 0 lamports.
import BN from "bn.js";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { TxVersion } from "@raydium-io/raydium-sdk-v2";
import { connection, memoIx, burnIx, buildTx, computeIxs, sendTracked, latestBlockhash, lookupTables } from "./chain.js";
import { raydiumFor } from "./raydium.js";
import { Rules, config, WSOL } from "../config.js";
import { log } from "./log.js";

const memoFor = (kind, coin, lamports) => (kind === "shield" ? Rules.memo.shield(coin, lamports) : Rules.memo.burn(coin, lamports));
const toIx = i => new TransactionInstruction({
  programId: new PublicKey(i.programId),
  keys: i.accounts.map(a => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
  data: Buffer.from(i.data, "base64")
});

async function curveBuy({ wallet, pool, spend, kind }) {
  const ray = await raydiumFor(wallet);
  const made = await ray.launchpad.buyToken({
    mintA: new PublicKey(pool.mint), buyAmount: new BN(spend.toString()), slippage: new BN(config.slippageBps),
    txVersion: TxVersion.V0
  });
  const minOut = BigInt(made.extInfo.minDecimalOutAmount.toFixed(0));
  const instructions = [
    ...computeIxs(400_000, 50_000),
    ...made.builder.allInstructions.filter(i => !i.programId.equals(computeIxs()[0].programId)),
    burnIx(wallet.publicKey, pool.mint, minOut, pool.decimals),
    memoIx(memoFor(kind, pool.mint, spend))
  ];
  const extra = (made.signers || []).filter(s => !s.publicKey.equals(wallet.publicKey));
  return { instructions, minOut, luts: [], signers: extra };
}

async function jupiterBuy({ wallet, pool, spend, kind }) {
  const q = await (await fetch(`${config.jupiterApi}/quote?inputMint=${WSOL}&outputMint=${pool.mint}&amount=${spend}&slippageBps=${config.slippageBps}`)).json();
  if (!q || !q.outAmount) throw new Error("no Jupiter route: " + JSON.stringify(q).slice(0, 200));
  const r = await fetch(`${config.jupiterApi}/swap-instructions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ quoteResponse: q, userPublicKey: wallet.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true })
  });
  const j = await r.json();
  if (j.error) throw new Error("Jupiter: " + j.error);
  const minOut = BigInt(q.otherAmountThreshold);
  const instructions = [
    ...(j.computeBudgetInstructions || []).map(toIx),
    ...(j.otherInstructions || []).map(toIx),
    ...(j.setupInstructions || []).map(toIx),
    toIx(j.swapInstruction),
    ...(j.cleanupInstruction ? [toIx(j.cleanupInstruction)] : []),
    burnIx(wallet.publicKey, pool.mint, minOut, pool.decimals),
    memoIx(memoFor(kind, pool.mint, spend))
  ];
  return { instructions, minOut, luts: await lookupTables(j.addressLookupTableAddresses || []), signers: [] };
}

/**
 * rec: the tracked record in state (status, sig, ..., spend, minOut, sweep)
 * Returns "confirmed" | "dry" | "pending" | "retry".
 */
export async function buyAndBurn({ wallet, pool, spend, kind, rec, save, onAction, rebuild = true }) {
  rec.spend = rec.spend || spend.toString();
  let minOut = rec.minOut ? BigInt(rec.minOut) : 0n;
  const label = `${kind === "shield" ? "shield" : "triangle"} ${pool.mint}`;
  const outcome = await sendTracked({
    record: rec, save, wallet, label, rebuild,
    build: async () => {
      const route = pool.status === 0 ? await curveBuy({ wallet, pool, spend: BigInt(rec.spend), kind }) : await jupiterBuy({ wallet, pool, spend: BigInt(rec.spend), kind });
      minOut = route.minOut;
      rec.minOut = minOut.toString(); rec.route = pool.status === 0 ? "launchlab" : "jupiter";
      const { blockhash, lastValidBlockHeight } = await latestBlockhash();
      return { tx: buildTx({ payer: wallet.publicKey, instructions: route.instructions, blockhash, luts: route.luts, signers: route.signers }), lastValidBlockHeight };
    }
  });
  if (outcome === "dry") log(`[dry] ${label}: would spend ${Rules.formatSol(BigInt(rec.spend))} SOL via ${rec.route}, burn at least ${Rules.formatTokens(minOut, pool.decimals)} tokens`);
  if (outcome !== "confirmed") return outcome;
  if (!rec.recorded) {
    onAction({ sig: rec.sig, blockTime: Math.floor(Date.now() / 1000), kind: kind === "shield" ? "shield" : "burn", coin: pool.mint, lamports: rec.spend, burnedRaw: rec.minOut, decimals: pool.decimals });
    rec.recorded = true; save();
  }
  await sweep({ wallet, pool, kind, rec, save, onAction });
  return "confirmed";
}

// burn whatever the keeper still holds of the coin (the part received above the minimum)
async function sweep({ wallet, pool, kind, rec, save, onAction }) {
  const ata = getAssociatedTokenAddressSync(new PublicKey(pool.mint), wallet.publicKey);
  const bal = await connection.getTokenAccountBalance(ata, "confirmed").catch(() => null);
  const rest = bal ? BigInt(bal.value.amount) : 0n;
  if (rest <= 0n && (!rec.sweep || rec.sweep.status === "confirmed")) return;
  rec.sweep = rec.sweep || {};
  if (rec.sweep.status !== "sent" && rest <= 0n) return;
  const out = await sendTracked({
    record: rec.sweep, save, wallet, label: `${kind} sweep ${pool.mint}`,
    build: async () => {
      const { blockhash, lastValidBlockHeight } = await latestBlockhash();
      rec.sweep.amount = rest.toString();
      const instructions = [...computeIxs(60_000, 20_000), burnIx(wallet.publicKey, pool.mint, rest, pool.decimals), memoIx(memoFor(kind, pool.mint, 0n))];
      return { tx: buildTx({ payer: wallet.publicKey, instructions, blockhash }), lastValidBlockHeight };
    }
  });
  if (out === "confirmed" && !rec.sweep.recorded) {
    onAction({ sig: rec.sweep.sig, blockTime: Math.floor(Date.now() / 1000), kind: kind === "shield" ? "shield" : "burn", coin: pool.mint, lamports: "0", burnedRaw: rec.sweep.amount, decimals: pool.decimals });
    rec.sweep.recorded = true; save();
  }
}
