import { Raydium } from "@raydium-io/raydium-sdk-v2";
import { connection } from "./chain.js";

let cached = null;
export async function raydiumFor(wallet) {
  if (cached && cached.key === wallet.publicKey.toBase58()) return cached.r;
  const r = await Raydium.load({
    connection, cluster: "mainnet",
    owner: wallet.keypair || wallet.publicKey,
    disableLoadToken: true, disableFeatureCheck: true, blockhashCommitment: "confirmed"
  });
  cached = { key: wallet.publicKey.toBase58(), r };
  return r;
}
