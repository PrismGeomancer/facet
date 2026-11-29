// Keeper configuration. Values come from keeper/.env (or the process environment); the rule
// numbers come from the same file the site uses, so the page and the keeper never disagree.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export const Rules = require("../assets/rules.js");

// minimal .env reader: KEY=value lines, no expansion; never logged
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnv(path.join(here, ".env"));

const env = (k, d = "") => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
const num = (k, d) => { const v = Number(env(k, "")); return Number.isFinite(v) && env(k, "") !== "" ? v : d; };
const list = k => env(k, "").split(",").map(s => s.trim()).filter(Boolean);
const sol = v => BigInt(Math.round(v * 1e9));

const argv = new Set(process.argv.slice(2));
// dry run unless LIVE=1, and always when --dry is passed
export const DRY = argv.has("--dry") || env("LIVE") !== "1";
export const ONCE = argv.has("--once");

export const config = {
  rpc: env("RPC_URL", "https://api.mainnet-beta.solana.com"),
  heliusKey: env("HELIUS_API_KEY"),
  platformConfig: env("PLATFORM_CONFIG"),
  startedAt: env("STARTED_AT"),
  coins: list("COINS"),
  excludeOwners: list("EXCLUDE_OWNERS"),
  jupiterApi: env("JUPITER_API", "https://lite-api.jup.ag/swap/v1"),
  maxLamportsPerTx: sol(num("MAX_SOL_PER_TX", 5)),
  maxLamportsPerRound: sol(num("MAX_SOL_PER_ROUND", 50)),
  feeReserveLamports: sol(num("FEE_RESERVE_SOL", 0.05)), // kept in the wallet for network fees, never paid out
  slippageBps: num("SLIPPAGE_BPS", 300),
  shieldIntervalMs: 60_000,
  diamondBatch: 20,
  stateDir: path.join(here, "state"),
  ledgerPath: env("LEDGER_PATH", path.join(here, "..", "ledger.json")),
  rule: Object.assign({}, Rules.DEFAULT_RULE)
};

export const LAUNCHLAB_PROGRAM = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";
export const LAUNCHLAB_SOL_CONFIG = "6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX";
export const WSOL = "So11111111111111111111111111111111111111112";
export const BURN_ADDRESS = "1nc1nerator11111111111111111111111111111111";
// token-account owners that are pool vaults, never holders
export const VAULT_AUTHORITIES = [
  "WLHv2UAZm6z4KyaaELi5pjdbJh6RESMva1Rnn8pJVVh",  // LaunchLab vault authority (getPdaLaunchpadAuth)
  "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL", // Raydium CPMM authority
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1"  // Raydium AMM v4 authority
];
