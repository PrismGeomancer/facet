// One time: create the Facet platform on Raydium LaunchLab.
//   fee 1% of every curve trade (feeRate 10000 of 1,000,000), creator share 0,
//   fee recipient = the keeper wallet, LP after migration: 100% burned (no platform or creator share).
// Dry run by default (builds and simulates, prints the platform id). LIVE=1 sends it.
import BN from "bn.js";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TxVersion, LAUNCHPAD_PROGRAM, getPdaPlatformId, PlatformConfig } from "@raydium-io/raydium-sdk-v2";
import { connection, loadWallet, sendTracked, buildTx, latestBlockhash, computeIxs } from "./lib/chain.js";
import { raydiumFor } from "./lib/raydium.js";
import { writeAtomic } from "./lib/state.js";
import { config, DRY } from "./config.js";
import { log } from "./lib/log.js";
import path from "node:path";
import fs from "node:fs";

const CPMM_PROGRAM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const FEE_RATE = 10_000;        // 1% (denominator 1,000,000)
const CREATOR_FEE_RATE = 0;
const NAME = process.env.PLATFORM_NAME || "Facet";
const WEB = process.env.PLATFORM_WEB || process.env.SITE_URL || "";
const IMG = process.env.PLATFORM_IMG || "";
const CP_CONFIG_ID = process.env.CP_CONFIG_ID || "D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2"; // CPMM config used when a coin migrates

const wallet = loadWallet();
const platformId = getPdaPlatformId(LAUNCHPAD_PROGRAM, wallet.publicKey).publicKey;
log(`admin and fee wallet ${wallet.publicKey.toBase58()} · platform id ${platformId.toBase58()} · ${DRY ? "DRY RUN" : "LIVE"}`);

const existing = await connection.getAccountInfo(platformId, "confirmed");
if (existing) {
  const p = PlatformConfig.decode(existing.data);
  log(`platform already exists: feeRate ${p.feeRate.toString()} · creatorFeeRate ${p.creatorFeeRate.toString()} · claim wallet ${p.platformClaimFeeWallet.toBase58()}`);
  log(`FACET_CONFIG.platformConfig = "${platformId.toBase58()}"`);
  process.exit(0);
}

const cp = await connection.getAccountInfo(new PublicKey(CP_CONFIG_ID), "confirmed");
if (!cp || cp.owner.toBase58() !== CPMM_PROGRAM) throw new Error(`CP_CONFIG_ID ${CP_CONFIG_ID} is not a Raydium CPMM config`);

const ray = await raydiumFor(wallet);
const record = {};
const file = path.join(config.stateDir, DRY ? "platform.dry.json" : "platform.json");
if (fs.existsSync(file)) Object.assign(record, JSON.parse(fs.readFileSync(file, "utf8")));
const save = () => writeAtomic(file, record);

const outcome = await sendTracked({
  record, save, wallet, label: "create platform",
  build: async () => {
    const { builder } = await ray.launchpad.createPlatformConfig({
      programId: LAUNCHPAD_PROGRAM,
      platformAdmin: wallet.publicKey,
      platformClaimFeeWallet: wallet.publicKey,
      platformLockNftWallet: wallet.publicKey,
      platformVestingWallet: wallet.publicKey,
      cpConfigId: new PublicKey(CP_CONFIG_ID),
      migrateCpLockNftScale: { platformScale: new BN(0), creatorScale: new BN(0), burnScale: new BN(1_000_000) },
      transferFeeExtensionAuth: SystemProgram.programId,
      creatorFeeRate: new BN(CREATOR_FEE_RATE),
      feeRate: new BN(FEE_RATE),
      name: NAME, web: WEB, img: IMG,
      txVersion: TxVersion.V0
    });
    const { blockhash, lastValidBlockHeight } = await latestBlockhash();
    const instructions = [...computeIxs(200_000, 20_000), ...builder.allInstructions.filter(i => !i.programId.equals(computeIxs()[0].programId))];
    return { tx: buildTx({ payer: wallet.publicKey, instructions, blockhash }), lastValidBlockHeight };
  }
});
if (outcome === "confirmed") log(`created: ${record.sig}`);
log(`FACET_CONFIG.platformConfig = "${platformId.toBase58()}"   (keeper .env: PLATFORM_CONFIG=${platformId.toBase58()})`);
if (outcome === "dry") log("dry run only. Set LIVE=1 to send it.");
