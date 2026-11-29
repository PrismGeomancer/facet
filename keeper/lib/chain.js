// Solana plumbing: wallet, RPC, memo + burn instructions, and a crash-safe send.
// "Crash-safe" means the signature and its blockhash expiry are saved before the transaction
// is broadcast, so after a restart the keeper can tell for certain whether it landed.
import fs from "node:fs";
import bs58 from "bs58";
import {
  Connection, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction,
  ComputeBudgetProgram, AddressLookupTableAccount
} from "@solana/web3.js";
import { createBurnCheckedInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { config, DRY } from "../config.js";
import { log } from "./log.js";

export const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const TX_LIMIT = 1232;

export const connection = new Connection(config.rpc, { commitment: "confirmed" });

// The keeper key: KEEPER_SECRET_KEY as a base58 string or a JSON byte array, or KEEPER_KEYPAIR_PATH.
// For dry runs without a key, KEEPER_PUBKEY is enough (nothing can be signed).
export function loadWallet() {
  const raw = process.env.KEEPER_SECRET_KEY || (process.env.KEEPER_KEYPAIR_PATH && fs.readFileSync(process.env.KEEPER_KEYPAIR_PATH, "utf8"));
  if (raw) {
    const s = raw.trim();
    const bytes = s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s);
    const kp = Keypair.fromSecretKey(bytes);
    return { publicKey: kp.publicKey, keypair: kp };
  }
  if (process.env.KEEPER_PUBKEY) {
    if (!DRY) throw new Error("LIVE=1 needs KEEPER_SECRET_KEY or KEEPER_KEYPAIR_PATH");
    return { publicKey: new PublicKey(process.env.KEEPER_PUBKEY), keypair: null };
  }
  throw new Error("set KEEPER_SECRET_KEY (or KEEPER_PUBKEY for a dry run)");
}

export function memoIx(text) {
  return new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(text, "utf8") });
}

export function burnIx(owner, mint, amountRaw, decimals) {
  const ata = getAssociatedTokenAddressSync(new PublicKey(mint), owner, false, TOKEN_PROGRAM_ID);
  return createBurnCheckedInstruction(ata, new PublicKey(mint), owner, BigInt(amountRaw), decimals, [], TOKEN_PROGRAM_ID);
}

export function computeIxs(units = 400_000, microLamports = 50_000) {
  return [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports })];
}

export async function lookupTables(addresses = []) {
  const out = [];
  for (const a of addresses) {
    const r = await connection.getAddressLookupTable(new PublicKey(a));
    if (r.value) out.push(r.value);
  }
  return out;
}

export function buildTx({ payer, instructions, blockhash, luts = [], signers = [] }) {
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message(luts);
  const tx = new VersionedTransaction(msg);
  if (signers.length) tx.sign(signers);
  return tx;
}

export function txSize(tx) {
  try { return tx.serialize().length; } catch { return Infinity; }
}

export async function simulate(tx) {
  const sim = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed" });
  if (sim.value.err) {
    const e = new Error("simulation failed: " + JSON.stringify(sim.value.err));
    e.logs = (sim.value.logs || []).slice(-12);
    throw e;
  }
  return sim.value;
}

/**
 * Send once, tracked by `record` (a plain object stored in the keeper state).
 * - record.status: undefined | "sent" | "confirmed" | "expired" | "failed"
 * - build(): returns { tx (signed except by the wallet), lastValidBlockHeight }
 * - save(): persists the state (atomic)
 * Returns "confirmed" | "dry" | "pending" | "retry".
 */
export async function sendTracked({ record, build, save, wallet, label, rebuild = true }) {
  if (record.status === "confirmed") return "confirmed";
  if (record.status === "sent") {
    const outcome = await resolveSent(record);
    if (outcome === "confirmed") { record.status = "confirmed"; save(); return "confirmed"; }
    if (outcome === "pending") return "pending";
    record.status = outcome; // expired or failed: safe to build again
    record.attempts = (record.attempts || 0) + 1;
    save();
    if (!rebuild) return "retry";
  }
  const { tx, lastValidBlockHeight } = await build();
  if (txSize(tx) > TX_LIMIT) throw new Error(`${label}: transaction too large (${txSize(tx)} bytes)`);
  await simulate(tx);
  if (DRY) { log(`[dry] ${label}: simulated ok, not sent`); return "dry"; }
  tx.sign([wallet.keypair]);
  const sig = bs58.encode(tx.signatures[0]);
  record.status = "sent"; record.sig = sig; record.lastValidBlockHeight = lastValidBlockHeight; record.sentAt = Date.now();
  save(); // persisted before broadcast
  const raw = tx.serialize();
  await connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 });
  log(`${label}: sent ${sig}`);
  for (;;) {
    const outcome = await resolveSent(record);
    if (outcome === "confirmed") { record.status = "confirmed"; save(); log(`${label}: confirmed ${sig}`); return "confirmed"; }
    if (outcome !== "pending") { record.status = outcome; record.attempts = (record.attempts || 0) + 1; save(); log(`${label}: ${outcome} ${sig}`); return "retry"; }
    await connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
    await new Promise(r => setTimeout(r, 2500));
  }
}

// confirmed | failed | expired | pending — decided by the signature status and the blockhash expiry
async function resolveSent(record) {
  const { value } = await connection.getSignatureStatuses([record.sig], { searchTransactionHistory: true });
  const st = value[0];
  if (st && st.err) return "failed";
  if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return "confirmed";
  const height = await connection.getBlockHeight("confirmed");
  if (height > record.lastValidBlockHeight) {
    // one last look: a status can lag the block height
    const again = (await connection.getSignatureStatuses([record.sig], { searchTransactionHistory: true })).value[0];
    if (again && !again.err && again.confirmationStatus) return "confirmed";
    return "expired";
  }
  return "pending";
}

export async function latestBlockhash() {
  return connection.getLatestBlockhash("confirmed");
}

export { PublicKey, Keypair, AddressLookupTableAccount };
