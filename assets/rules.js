/* Facet rules: the round clock, the fee split, the Diamond share, the Shield trigger and the memo
   formats. Pure functions, no I/O. Loaded by index.html (as window.FacetRules), by the keeper and
   by the tests, so the page and the keeper always run the same math. Lamports are BigInt. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FacetRules = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DEFAULT_RULE = Object.freeze({
    feeBps: 100,          // 1% of every curve trade
    diamondBps: 40,       // 0.4% -> holders
    shieldBps: 30,        // 0.3% -> the coin's reserve
    triangleBps: 30,      // 0.3% -> buy and burn
    creatorBps: 0,
    facetBps: 0,
    roundHours: 6,        // rounds end at 00:00, 06:00, 12:00, 18:00 UTC
    diamondMinSol: 0.1,   // minimum balance, in SOL worth of the coin at the snapshot
    dustLamports: 5000,   // a share below this carries to the next round
    shieldTriggerPct: 30, // act when the price is this far under the 24h high
    shieldSpendPct: 20,   // spend at most this share of the reserve per buy
    shieldCooldownMin: 60,// at most one buy per this many minutes
    priceMaxAgeSec: 120,  // never act on a price older than this
    supply: 1000000000,
    decimals: 6
  });

  const LAMPORTS_PER_SOL = 1000000000n;
  const HOUR = 3600 * 1000;

  /* ---------------- round clock ---------------- */
  function periodMs(rule) { return (rule || DEFAULT_RULE).roundHours * HOUR; }

  // The first round boundary strictly after `now` (ms). Rounds are aligned to 00:00 UTC.
  function nextBoundary(now, rule) {
    const p = periodMs(rule);
    return (Math.floor(now / p) + 1) * p;
  }
  function lastBoundary(now, rule) {
    const p = periodMs(rule);
    return Math.floor(now / p) * p;
  }
  function msUntilClose(now, rule) { return nextBoundary(now, rule) - now; }

  function pad2(n) { return String(n).padStart(2, "0"); }
  function formatCountdown(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
  }

  function toMs(t) {
    if (t === undefined || t === null || t === "") return null;
    if (typeof t === "number") return t;
    const n = Date.parse(t);
    return Number.isFinite(n) ? n : null;
  }

  // The round in progress at `now`. Round 1 is the one in progress at `startedAt`.
  // Without a start time the clock is simply on round 1.
  function roundAt(now, startedAt, rule) {
    const s = toMs(startedAt);
    if (s === null || now < s) return 1;
    const p = periodMs(rule);
    return 1 + Math.floor(now / p) - Math.floor(s / p);
  }
  // The round whose close is the most recent boundary at or before `now` (0 = none closed yet).
  function closedRoundAt(now, startedAt, rule) { return roundAt(now, startedAt, rule) - 1; }
  // When round `n` closes (ms).
  function roundCloseTime(n, startedAt, rule) {
    const s = toMs(startedAt);
    const p = periodMs(rule);
    const base = s === null ? lastBoundary(Date.now(), rule) : Math.floor(s / p) * p;
    return base + n * p;
  }

  /* ---------------- fee math ---------------- */
  function toBig(x) {
    if (typeof x === "bigint") return x;
    if (typeof x === "number") {
      if (!Number.isInteger(x)) throw new TypeError("lamports must be an integer");
      return BigInt(x);
    }
    return BigInt(String(x));
  }

  // The 1% fee taken from a trade of `volumeLamports`.
  function feeOnVolume(volumeLamports, rule) {
    const r = rule || DEFAULT_RULE;
    return (toBig(volumeLamports) * BigInt(r.feeBps)) / 10000n;
  }

  // Cut a collected fee 40 / 30 / 30. Integer lamports, floor on Diamond and Shield, the
  // remainder goes to Triangle, so the three parts always add up to the input exactly.
  function splitFee(feeLamports, rule) {
    const r = rule || DEFAULT_RULE;
    const fee = toBig(feeLamports);
    if (fee < 0n) throw new RangeError("fee must not be negative");
    const total = BigInt(r.diamondBps + r.shieldBps + r.triangleBps);
    const diamond = (fee * BigInt(r.diamondBps)) / total;
    const shield = (fee * BigInt(r.shieldBps)) / total;
    const triangle = fee - diamond - shield;
    return { diamond, shield, triangle };
  }

  // The lab: what the fee does on a given volume, over a number of rounds.
  function labMath(volumePerRoundSol, rounds, rule) {
    const vol = BigInt(Math.round(volumePerRoundSol * 1e9)) * BigInt(Math.max(1, Math.round(rounds)));
    const fee = feeOnVolume(vol, rule);
    return Object.assign({ fee, volume: vol }, splitFee(fee, rule));
  }

  function formatSol(lamports, maxDecimals) {
    const md = maxDecimals === undefined ? 4 : maxDecimals;
    const v = toBig(lamports);
    const neg = v < 0n;
    const a = neg ? -v : v;
    const whole = a / LAMPORTS_PER_SOL;
    let frac = (a % LAMPORTS_PER_SOL).toString().padStart(9, "0").slice(0, md).replace(/0+$/, "");
    const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (neg ? "-" : "") + w + (frac ? "." + frac : "");
  }

  function formatTokens(raw, decimals, maxDecimals) {
    const d = decimals === undefined ? 6 : decimals;
    const v = toBig(raw);
    const base = 10n ** BigInt(d);
    const whole = (v / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const md = maxDecimals === undefined ? 0 : maxDecimals;
    const frac = md ? (v % base).toString().padStart(d, "0").slice(0, md).replace(/0+$/, "") : "";
    return whole + (frac ? "." + frac : "");
  }

  /* ---------------- Diamond share ---------------- */
  // Raw token amount worth `minSol` at `priceSolPerToken` (SOL per whole token). Rounded up.
  function minBalanceRaw(priceSolPerToken, rule) {
    const r = rule || DEFAULT_RULE;
    if (!(priceSolPerToken > 0)) return null;
    const raw = (r.diamondMinSol / priceSolPerToken) * 10 ** r.decimals;
    // trim float noise (0.1 / 1e-6 = 100000.00000000001) before rounding up
    return BigInt(Math.ceil(Number(raw.toPrecision(12))));
  }

  /*
   * balances: [{ owner, amount }] raw token amounts, one entry per token account (an owner may have several).
   * excluded: iterable of owner addresses that never receive a share (vaults, burn address, keeper, creator vault).
   * Returns { payouts: [{ owner, lamports, balance }], carry, eligible, totalEligibleBalance }.
   * Shares are floored to lamports; shares below the dust limit are not paid, and everything not
   * paid (dust and rounding) carries to the next round.
   */
  function diamondShares(input) {
    const r = input.rule || DEFAULT_RULE;
    const bucket = toBig(input.bucket);
    const min = input.minBalance === undefined || input.minBalance === null ? 0n : toBig(input.minBalance);
    const dust = BigInt(input.dustLamports === undefined ? r.dustLamports : input.dustLamports);
    const excluded = new Set(input.excluded || []);

    const byOwner = new Map();
    for (const b of input.balances || []) {
      if (!b || !b.owner || excluded.has(b.owner)) continue;
      const amt = toBig(b.amount);
      if (amt <= 0n) continue;
      byOwner.set(b.owner, (byOwner.get(b.owner) || 0n) + amt);
    }
    const eligible = [...byOwner.entries()]
      .filter(([, bal]) => bal >= min)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const total = eligible.reduce((s, [, bal]) => s + bal, 0n);

    const payouts = [];
    let paid = 0n;
    if (total > 0n && bucket > 0n) {
      for (const [owner, bal] of eligible) {
        const share = (bucket * bal) / total;
        if (share >= dust && share > 0n) { payouts.push({ owner, lamports: share, balance: bal }); paid += share; }
      }
    }
    return { payouts, carry: bucket - paid, eligible: eligible.length, totalEligibleBalance: total };
  }

  /* ---------------- Shield trigger ---------------- */
  function pctFromHigh(price, high) {
    if (!(price > 0) || !(high > 0)) return null;
    return (price / high - 1) * 100;
  }
  // 0 at the high, 1 when the price is `shieldTriggerPct` under it.
  function distanceToTrigger(price, high, rule) {
    const r = rule || DEFAULT_RULE;
    const p = pctFromHigh(price, high);
    if (p === null) return 0;
    return Math.min(1, Math.max(0, -p / r.shieldTriggerPct));
  }

  /*
   * { price, high24h, priceAt (ms), now (ms), reserve (lamports), lastBuyAt (ms|null), capLamports? }
   * -> { act, reason, spend }
   */
  function shieldDecision(input) {
    const r = input.rule || DEFAULT_RULE;
    const now = input.now;
    const reserve = toBig(input.reserve || 0);
    const no = reason => ({ act: false, reason, spend: 0n });
    if (!(input.price > 0) || !(input.high24h > 0)) return no("no-price");
    if (!Number.isFinite(input.priceAt) || now - input.priceAt > r.priceMaxAgeSec * 1000) return no("stale-price");
    // trigger: price at or below high * (1 - 30%); integer basis points to avoid float edges
    const ratioBps = Math.round((input.price / input.high24h) * 1e6);
    if (ratioBps > (100 - r.shieldTriggerPct) * 1e4) return no("above-trigger");
    if (reserve <= 0n) return no("empty-reserve");
    if (input.lastBuyAt !== null && input.lastBuyAt !== undefined && now - input.lastBuyAt < r.shieldCooldownMin * 60000)
      return no("cooldown");
    let spend = (reserve * BigInt(r.shieldSpendPct)) / 100n;
    if (spend > reserve) spend = reserve;
    if (input.capLamports !== undefined && input.capLamports !== null) {
      const cap = toBig(input.capLamports);
      if (spend > cap) spend = cap;
    }
    if (spend <= 0n) return no("too-small");
    return { act: true, reason: "trigger", spend };
  }

  /* ---------------- memos ---------------- */
  const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const UINT = /^(0|[1-9][0-9]*)$/;
  function check(coin, lamports) {
    if (!B58.test(String(coin))) throw new TypeError("coin must be a base58 mint address");
    const l = toBig(lamports);
    if (l < 0n) throw new RangeError("lamports must not be negative");
    return l;
  }
  const memo = {
    diamond(coin, round, lamports) {
      const l = check(coin, lamports);
      if (!Number.isInteger(round) || round < 1) throw new RangeError("round must be a positive integer");
      return `facet:diamond:${coin}:${round}:${l}`;
    },
    shield(coin, lamports) { return `facet:shield:${coin}:${check(coin, lamports)}`; },
    burn(coin, lamports) { return `facet:burn:${coin}:${check(coin, lamports)}`; }
  };

  // Parse one memo string. Accepts the RPC's "[len] text" form too. Returns null for anything else.
  function parseMemo(text) {
    if (typeof text !== "string") return null;
    const t = text.replace(/^\[\d+\]\s*/, "").trim();
    const p = t.split(":");
    if (p[0] !== "facet") return null;
    if (p[1] === "diamond" && p.length === 5 && B58.test(p[2]) && UINT.test(p[3]) && UINT.test(p[4]) && p[3] !== "0")
      return { kind: "diamond", coin: p[2], round: Number(p[3]), lamports: BigInt(p[4]) };
    if ((p[1] === "shield" || p[1] === "burn") && p.length === 4 && B58.test(p[2]) && UINT.test(p[3]))
      return { kind: p[1], coin: p[2], lamports: BigInt(p[3]) };
    return null;
  }
  // The `memo` field of getSignaturesForAddress joins several memos with "; ".
  function parseMemoField(field) {
    if (typeof field !== "string") return [];
    return field.split(/;\s*(?=\[\d+\])/).map(parseMemo).filter(Boolean);
  }

  /* ---------------- ledger ---------------- */
  /*
   * One finalized transaction (getTransaction, jsonParsed) -> ledger actions. Only transactions
   * signed and paid by the Facet wallet count; Diamond amounts and wallet counts come from the
   * transfers themselves and burned amounts from the burn instructions, not from the memo.
   */
  function parseLedgerTx(sig, tx, keeper) {
    if (!tx || !tx.meta || tx.meta.err || !tx.transaction) return [];
    const msg = tx.transaction.message;
    const keyOf = k => (typeof k === "string" ? k : k && k.pubkey);
    const payer = msg.accountKeys && msg.accountKeys[0];
    if (!payer || keyOf(payer) !== keeper || (typeof payer === "object" && payer.signer === false)) return [];
    const inner = (tx.meta.innerInstructions || []).reduce((a, x) => a.concat(x.instructions || []), []);
    const all = (msg.instructions || []).concat(inner);
    const memos = all.filter(i => i.program === "spl-memo" && typeof i.parsed === "string").map(i => parseMemo(i.parsed)).filter(Boolean);
    if (!memos.length) return [];
    const transfers = (msg.instructions || []).filter(i => i.program === "system" && i.parsed && i.parsed.type === "transfer" && i.parsed.info.source === keeper);
    const burns = all.filter(i => i.program === "spl-token" && i.parsed && (i.parsed.type === "burn" || i.parsed.type === "burnChecked"));
    return memos.map(m => {
      const a = { sig, blockTime: tx.blockTime || 0, kind: m.kind, coin: m.coin };
      if (m.kind === "diamond") {
        a.round = m.round;
        a.lamports = transfers.reduce((s, t) => s + BigInt(t.parsed.info.lamports), 0n).toString();
        a.wallets = transfers.length;
      } else {
        a.lamports = m.lamports.toString();
        const b = burns.filter(x => x.parsed.info.mint === m.coin && x.parsed.info.authority === keeper);
        a.burnedRaw = b.reduce((s, x) => s + BigInt(x.parsed.info.amount || (x.parsed.info.tokenAmount && x.parsed.info.tokenAmount.amount) || 0), 0n).toString();
        const dec = b.find(x => x.parsed.info.tokenAmount);
        if (dec) a.decimals = dec.parsed.info.tokenAmount.decimals;
      }
      return a;
    });
  }

  /*
   * actions: [{ sig, blockTime (s), kind, coin, round?, lamports, wallets?, burnedRaw?, decimals? }]
   * Diamond rows use the round in the memo. Burns belong to the round that closed last before them;
   * Shield buys to the round they happened in.
   * Returns { rows: [...], totals: { diamond, shield, burnedRaw } }, newest round first.
   */
  function buildLedger(actions, startedAt, rule) {
    const rows = new Map();
    const totals = { diamond: 0n, shield: 0n, burnedRaw: 0n, wallets: 0 };
    const seen = new Set();
    for (const a of actions || []) {
      if (!a || seen.has(a.sig + ":" + a.kind + ":" + a.coin)) continue;
      seen.add(a.sig + ":" + a.kind + ":" + a.coin);
      const t = (a.blockTime || 0) * 1000;
      let round;
      if (a.kind === "diamond") round = a.round;
      else if (a.kind === "burn") round = Math.max(1, closedRoundAt(t, startedAt, rule));
      else round = roundAt(t, startedAt, rule);
      const key = round + ":" + a.coin;
      if (!rows.has(key)) rows.set(key, { round, coin: a.coin, diamond: 0n, wallets: 0, shield: 0n, burnedRaw: 0n, decimals: a.decimals === undefined ? 6 : a.decimals, sigs: [], lastTime: 0 });
      const row = rows.get(key);
      const lam = toBig(a.lamports || 0);
      if (a.kind === "diamond") { row.diamond += lam; row.wallets += a.wallets || 0; totals.diamond += lam; totals.wallets += a.wallets || 0; }
      if (a.kind === "shield") { row.shield += lam; totals.shield += lam; }
      if (a.burnedRaw !== undefined && a.burnedRaw !== null) { row.burnedRaw += toBig(a.burnedRaw); totals.burnedRaw += toBig(a.burnedRaw); }
      row.sigs.push({ sig: a.sig, kind: a.kind, blockTime: a.blockTime || 0 });
      row.lastTime = Math.max(row.lastTime, a.blockTime || 0);
    }
    const out = [...rows.values()].map(r => Object.assign(r, { closesAt: roundCloseTime(r.round, startedAt, rule) }));
    out.sort((a, b) => b.round - a.round || (a.coin < b.coin ? -1 : 1));
    return { rows: out, totals };
  }

  return {
    DEFAULT_RULE, LAMPORTS_PER_SOL,
    nextBoundary, lastBoundary, msUntilClose, formatCountdown, roundAt, closedRoundAt, roundCloseTime,
    feeOnVolume, splitFee, labMath, formatSol, formatTokens,
    minBalanceRaw, diamondShares,
    pctFromHigh, distanceToTrigger, shieldDecision,
    memo, parseMemo, parseMemoField,
    parseLedgerTx, buildLedger
  };
});
