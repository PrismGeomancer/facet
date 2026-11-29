// Coins and prices. The coin list is the LaunchLab pools of the Facet platform (read from the
// program, or from Raydium's list and then checked on chain). Prices: on the curve, the pool
// account itself; after migration, a Jupiter quote. The 24h high combines Raydium (curve) or
// GeckoTerminal (migrated) 15-minute candles with the keeper's own one-minute samples.
import { PublicKey } from "@solana/web3.js";
import { LaunchpadPool } from "@raydium-io/raydium-sdk-v2";
import { connection } from "./chain.js";
import { config, LAUNCHLAB_PROGRAM, WSOL } from "../config.js";
import { warn } from "./log.js";

const POOL_PLATFORM_OFFSET = LaunchpadPool.offsetOf("platformId");

async function getJSON(url, opts = {}, timeout = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal, headers: { accept: "application/json", ...(opts.headers || {}) } });
    if (!r.ok) throw new Error(`${r.status} ${url.split("?")[0]}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

export function decodePool(id, data) {
  const p = LaunchpadPool.decode(data);
  const a = Number(p.virtualA.sub(p.realA).toString()) / 10 ** p.mintDecimalsA;
  const b = Number(p.virtualB.add(p.realB).toString()) / 10 ** p.mintDecimalsB;
  return {
    id: id.toString(), status: p.status, mint: p.mintA.toBase58(), mintB: p.mintB.toBase58(), decimals: p.mintDecimalsA,
    platformId: p.platformId.toBase58(), vaultA: p.vaultA.toBase58(), vaultB: p.vaultB.toBase58(), creator: p.creator.toBase58(),
    platformFee: BigInt(p.platformFee.toString()), price: a > 0 ? b / a : 0, raw: p
  };
}

export async function readPools(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100).map(x => new PublicKey(x));
    const infos = await connection.getMultipleAccountsInfo(chunk, "confirmed");
    infos.forEach((acc, j) => { if (acc && acc.owner.toBase58() === LAUNCHLAB_PROGRAM) out.push(decodePool(chunk[j], acc.data)); });
  }
  return out;
}

export async function platformPools() {
  if (!config.platformConfig) return [];
  let pools = [];
  try {
    const res = await connection.getProgramAccounts(new PublicKey(LAUNCHLAB_PROGRAM), {
      commitment: "confirmed",
      filters: [{ dataSize: LaunchpadPool.span }, { memcmp: { offset: POOL_PLATFORM_OFFSET, bytes: config.platformConfig } }]
    });
    pools = res.map(r => decodePool(r.pubkey, r.account.data));
  } catch (e) {
    warn("program scan refused, using Raydium's list:", e.message);
    const ids = [];
    let next = "";
    for (let page = 0; page < 20; page++) {
      const j = await getJSON(`https://launch-mint-v1.raydium.io/get/list?sort=new&size=100&mintType=default&includeNsfw=true&platformId=${config.platformConfig}${next ? "&nextPageId=" + next : ""}`);
      const rows = (j.data && j.data.rows) || [];
      ids.push(...rows.map(r => r.poolId).filter(Boolean));
      next = j.data && j.data.nextPageId;
      if (!next || !rows.length) break;
    }
    pools = await readPools(ids);
  }
  // extra coins from COINS: find their pools through Raydium, then verify on chain
  if (config.coins.length) {
    const j = await getJSON(`https://launch-mint-v1.raydium.io/get/by/mints?ids=${config.coins.join(",")}`).catch(() => null);
    const ids = ((j && j.data && j.data.rows) || []).map(r => r.poolId).filter(Boolean);
    for (const p of await readPools(ids)) if (!pools.some(x => x.id === p.id)) pools.push(p);
  }
  return pools.filter(p => p.platformId === config.platformConfig && p.mintB === WSOL);
}

// Live price in SOL per whole token, with the time it was read.
export async function livePrice(pool) {
  if (pool.status === 0) {
    const [fresh] = await readPools([pool.id]);
    if (fresh && fresh.status === 0) return { price: fresh.price, at: Date.now(), source: "curve", pool: fresh };
    pool = fresh || pool;
  }
  if (pool.status === 2) {
    // price of a 0.1 SOL buy on the migrated pool
    const amount = 100_000_000;
    const q = await getJSON(`${config.jupiterApi}/quote?inputMint=${WSOL}&outputMint=${pool.mint}&amount=${amount}&slippageBps=${config.slippageBps}`);
    const out = Number(q.outAmount) / 10 ** pool.decimals;
    if (!(out > 0)) throw new Error("no route");
    return { price: 0.1 / out, at: Date.now(), source: "jupiter", pool };
  }
  return { price: 0, at: Date.now(), source: "migrating", pool };
}

export async function candleHigh(pool, migratedPair) {
  const since = Date.now() / 1000 - 86400;
  try {
    if (pool.status === 0) {
      const j = await getJSON(`https://launch-history-v1.raydium.io/kline?poolId=${pool.id}&interval=15m&limit=96`);
      const rows = (j.data && j.data.rows) || [];
      const hs = rows.filter(r => r.t >= since).map(r => +r.h).filter(h => h > 0);
      return hs.length ? Math.max(...hs) : null;
    }
    if (migratedPair) {
      const j = await getJSON(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${migratedPair}/ohlcv/minute?aggregate=15&limit=96&currency=token`);
      const list = (j.data && j.data.attributes && j.data.attributes.ohlcv_list) || [];
      const hs = list.filter(r => r[0] >= since).map(r => +r[2]).filter(h => h > 0);
      return hs.length ? Math.max(...hs) : null;
    }
  } catch (e) { warn("candles", pool.mint, e.message); }
  return null;
}

// DexScreener: the migrated pair address (for GeckoTerminal candles)
export async function migratedPair(mint) {
  try {
    const j = await getJSON(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    const pairs = (j.pairs || []).filter(p => p.chainId === "solana" && p.quoteToken && p.quoteToken.address === WSOL);
    pairs.sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
    return pairs[0] ? pairs[0].pairAddress : null;
  } catch { return null; }
}
