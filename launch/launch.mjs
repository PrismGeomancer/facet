// Facet launch: builds the one LaunchLab create transaction in the browser, simulates it, and
// sends it after the wallet signs. Bundled by build.mjs into ../assets/launch.js.
import { Connection, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { Raydium, TxVersion, LAUNCHPAD_PROGRAM } from "@raydium-io/raydium-sdk-v2";
import BN from "bn.js";

export { VersionedTransaction };

const SUPPLY_RAW = "1000000000000000"; // 1,000,000,000 tokens at 6 decimals
const DECIMALS = 6;

/**
 * Build and simulate the launch. Returns the serialized transaction (already signed by the new
 * mint keypair, waiting for the wallet), the real cost read from the simulation, and the mint.
 */
export async function buildLaunch({ rpc, owner, name, symbol, uri, buyLamports, platformId, configId, slippageBps = 100 }) {
  if (!platformId) throw new Error("platform config missing");
  const connection = new Connection(rpc, "confirmed");
  const ownerPk = new PublicKey(owner);
  const raydium = await Raydium.load({
    connection, owner: ownerPk, cluster: "mainnet",
    disableFeatureCheck: true, disableLoadToken: true, blockhashCommitment: "confirmed"
  });

  const mint = Keypair.generate();
  const buy = new BN(String(buyLamports || "0"));
  const createOnly = buy.isZero();
  const { transactions, extInfo } = await raydium.launchpad.createLaunchpad({
    programId: LAUNCHPAD_PROGRAM,
    platformId: new PublicKey(platformId),
    configId: new PublicKey(configId),
    mintA: mint.publicKey,
    decimals: DECIMALS,
    name, symbol, uri,
    migrateType: "cpmm",
    supply: new BN(SUPPLY_RAW),
    buyAmount: buy,
    createOnly,
    slippage: new BN(slippageBps),
    extraSigners: [mint],
    txVersion: TxVersion.V0,
    computeBudgetConfig: { units: 600000, microLamports: 100000 }
  });
  if (transactions.length !== 1) throw new Error(`launch needs ${transactions.length} transactions, expected one`);
  const tx = transactions[0];

  // the wallet must be the fee payer and the only other signer
  const keys = tx.message.staticAccountKeys;
  if (!keys[0].equals(ownerPk)) throw new Error("fee payer is not the connected wallet");
  const required = tx.message.header.numRequiredSignatures;
  const signers = keys.slice(0, required).map(k => k.toBase58());
  if (required !== 2 || !signers.includes(mint.publicKey.toBase58())) throw new Error("unexpected signers");

  const { lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const pre = await connection.getBalance(ownerPk, "confirmed");
  const sim = await connection.simulateTransaction(tx, {
    sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed",
    accounts: { encoding: "base64", addresses: [ownerPk.toBase58()] }
  });
  if (sim.value.err) {
    const e = new Error("simulation failed: " + JSON.stringify(sim.value.err));
    e.logs = sim.value.logs;
    throw e;
  }
  const post = sim.value.accounts && sim.value.accounts[0] ? sim.value.accounts[0].lamports : pre;
  const feeRes = await connection.getFeeForMessage(tx.message, "confirmed");
  const fee = BigInt(feeRes.value || 0);
  let total = BigInt(pre) - BigInt(post);
  const buyBig = BigInt(buy.toString());
  if (total < buyBig + fee) total += fee; // simulation state without the fee: add it
  const network = total > buyBig ? total - buyBig : total;

  return {
    transaction: tx.serialize(),
    mint: mint.publicKey.toBase58(),
    poolId: extInfo && extInfo.address && extInfo.address.poolId ? extInfo.address.poolId.toBase58() : "",
    totalLamports: total.toString(),
    networkLamports: network.toString(),
    feeLamports: fee.toString(),
    lastValidBlockHeight
  };
}

/** Send the signed bytes, rebroadcast until confirmed, then wait for finality. */
export async function sendAndFinalize({ rpc, signed, lastValidBlockHeight }) {
  const connection = new Connection(rpc, "confirmed");
  const raw = signed instanceof Uint8Array ? signed : new Uint8Array(signed);
  const sig = await connection.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 0 });
  let lastSend = Date.now();
  for (;;) {
    const { value } = await connection.getSignatureStatuses([sig], { searchTransactionHistory: false });
    const st = value[0];
    if (st && st.err) throw new Error("transaction failed: " + JSON.stringify(st.err));
    if (st && st.confirmationStatus === "finalized") return sig;
    if (!st || st.confirmationStatus === "processed") {
      const height = await connection.getBlockHeight("confirmed");
      if (height > lastValidBlockHeight) throw new Error("blockhash expired before confirmation");
      if (Date.now() - lastSend > 3000) {
        await connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
        lastSend = Date.now();
      }
    }
    await new Promise(r => setTimeout(r, 2000));
  }
}
