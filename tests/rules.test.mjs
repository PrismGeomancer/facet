import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const R = require("../assets/rules.js");

const H = 3600 * 1000;
const at = iso => Date.parse(iso);
const COIN = "So11111111111111111111111111111111111111112";

/* ---------------- round clock ---------------- */
test("next boundary is the next of 00/06/12/18 UTC", () => {
  assert.equal(R.nextBoundary(at("2026-11-28T00:00:00Z")), at("2026-11-28T06:00:00Z"));
  assert.equal(R.nextBoundary(at("2026-11-28T05:59:59.999Z")), at("2026-11-28T06:00:00Z"));
  assert.equal(R.nextBoundary(at("2026-11-28T11:00:00Z")), at("2026-11-28T12:00:00Z"));
  assert.equal(R.nextBoundary(at("2026-11-28T17:30:00Z")), at("2026-11-28T18:00:00Z"));
  assert.equal(R.nextBoundary(at("2026-11-28T23:00:00Z")), at("2026-11-29T00:00:00Z"));
  assert.equal(R.nextBoundary(at("2026-12-31T19:00:00Z")), at("2027-01-01T00:00:00Z"));
});

test("countdown formats hh:mm:ss and never goes negative", () => {
  assert.equal(R.formatCountdown(R.msUntilClose(at("2026-11-28T00:17:50Z"))), "05:42:10");
  assert.equal(R.formatCountdown(R.msUntilClose(at("2026-11-28T05:59:59Z"))), "00:00:01");
  assert.equal(R.formatCountdown(6 * H), "06:00:00");
  assert.equal(R.formatCountdown(-5), "00:00:00");
});

test("round number counts whole rounds since startedAt", () => {
  const s = "2026-11-28T10:00:00Z"; // in the 06-12 round
  assert.equal(R.roundAt(at("2026-11-28T10:00:00Z"), s), 1);
  assert.equal(R.roundAt(at("2026-11-28T11:59:59Z"), s), 1);
  assert.equal(R.roundAt(at("2026-11-28T12:00:00Z"), s), 2);
  assert.equal(R.roundAt(at("2026-11-29T12:00:00Z"), s), 6);
  assert.equal(R.closedRoundAt(at("2026-11-28T12:00:01Z"), s), 1);
  assert.equal(R.roundCloseTime(1, s), at("2026-11-28T12:00:00Z"));
  assert.equal(R.roundCloseTime(3, s), at("2026-11-29T00:00:00Z"));
});

test("without startedAt the clock shows round 1", () => {
  assert.equal(R.roundAt(Date.now(), ""), 1);
  assert.equal(R.roundAt(Date.now(), undefined), 1);
  assert.equal(R.roundAt(at("2026-01-01T00:00:00Z"), "2026-06-01T00:00:00Z"), 1, "before start is round 1");
});

/* ---------------- fee math ---------------- */
test("1% fee is cut 0.4 / 0.3 / 0.3", () => {
  const fee = R.feeOnVolume(100n * R.LAMPORTS_PER_SOL);
  assert.equal(fee, 1_000_000_000n);
  const s = R.splitFee(fee);
  assert.equal(s.diamond, 400_000_000n);
  assert.equal(s.shield, 300_000_000n);
  assert.equal(s.triangle, 300_000_000n);
});

test("split never creates or loses a lamport", () => {
  for (let x = 0n; x < 2000n; x++) {
    const s = R.splitFee(x);
    assert.equal(s.diamond + s.shield + s.triangle, x, `x=${x}`);
    assert.ok(s.diamond >= 0n && s.shield >= 0n && s.triangle >= 0n);
  }
  const big = 123_456_789_012_345_679n;
  const s = R.splitFee(big);
  assert.equal(s.diamond + s.shield + s.triangle, big);
  // remainder lands on Triangle
  const t = R.splitFee(7n);
  assert.deepEqual([t.diamond, t.shield, t.triangle], [2n, 2n, 3n]);
});

test("split rejects negatives and non-integers", () => {
  assert.throws(() => R.splitFee(-1n));
  assert.throws(() => R.splitFee(1.5));
});

test("lab math matches the split on volume x rounds", () => {
  const m = R.labMath(1000, 4);
  assert.equal(m.volume, 4000n * R.LAMPORTS_PER_SOL);
  assert.equal(R.formatSol(m.fee), "40");
  assert.equal(R.formatSol(m.diamond), "16");
  assert.equal(R.formatSol(m.shield), "12");
  assert.equal(R.formatSol(m.triangle), "12");
  assert.equal(R.formatSol(R.labMath(1, 1).diamond), "0.004");
  assert.equal(R.formatSol(R.labMath(10000, 28).fee), "2,800");
});

/* ---------------- Diamond share ---------------- */
test("Diamond shares by balance and floors to lamports", () => {
  const r = R.diamondShares({
    bucket: 1_000_000n,
    balances: [{ owner: "A", amount: 1n }, { owner: "B", amount: 1n }, { owner: "C", amount: 1n }],
    minBalance: 0n
  });
  assert.deepEqual(r.payouts.map(p => p.lamports), [333_333n, 333_333n, 333_333n]);
  assert.equal(r.carry, 1n);
});

test("Diamond merges token accounts per owner and applies the minimum balance", () => {
  const r = R.diamondShares({
    bucket: 10_000_000n,
    balances: [
      { owner: "A", amount: 600n }, { owner: "A", amount: 400n },  // 1000 total
      { owner: "B", amount: 1000n },
      { owner: "C", amount: 999n }                                // under the minimum
    ],
    minBalance: 1000n
  });
  assert.equal(r.eligible, 2);
  assert.deepEqual(r.payouts.map(p => [p.owner, p.lamports]), [["A", 5_000_000n], ["B", 5_000_000n]]);
  assert.equal(r.carry, 0n);
});

test("Diamond skips excluded owners (vaults, burn, keeper)", () => {
  const r = R.diamondShares({
    bucket: 1_000_000n,
    balances: [{ owner: "VAULT", amount: 10_000n }, { owner: "BURN", amount: 10_000n }, { owner: "A", amount: 10n }],
    excluded: ["VAULT", "BURN"],
    minBalance: 1n
  });
  assert.deepEqual(r.payouts.map(p => p.owner), ["A"]);
  assert.equal(r.payouts[0].lamports, 1_000_000n);
});

test("Diamond carries dust under 5,000 lamports to the next round", () => {
  const r = R.diamondShares({
    bucket: 100_000n,
    balances: [{ owner: "WHALE", amount: 990n }, { owner: "SHRIMP", amount: 10n }],
    minBalance: 1n
  });
  // SHRIMP's share is 1,000 lamports, under the dust limit
  assert.deepEqual(r.payouts.map(p => p.owner), ["WHALE"]);
  assert.equal(r.payouts[0].lamports, 99_000n);
  assert.equal(r.carry, 1_000n);
  const paid = r.payouts.reduce((s, p) => s + p.lamports, 0n);
  assert.equal(paid + r.carry, 100_000n, "nothing is created or lost");
});

test("Diamond with no eligible holder carries the whole bucket", () => {
  const r = R.diamondShares({ bucket: 50_000n, balances: [], minBalance: 1n });
  assert.equal(r.payouts.length, 0);
  assert.equal(r.carry, 50_000n);
});

test("minimum balance is 0.1 SOL worth at the pool price", () => {
  // price 0.000001 SOL per token -> 100,000 tokens -> 100,000 * 10^6 raw
  assert.equal(R.minBalanceRaw(0.000001), 100_000_000_000n);
  assert.equal(R.minBalanceRaw(0), null);
});

/* ---------------- Shield trigger ---------------- */
const NOW = at("2026-11-28T12:00:00Z");
const base = { high24h: 1.0, priceAt: NOW - 10_000, now: NOW, reserve: 1_000_000_000n, lastBuyAt: null };

test("Shield acts at 30% under the 24h high, not before", () => {
  assert.equal(R.shieldDecision({ ...base, price: 0.71 }).act, false);
  assert.equal(R.shieldDecision({ ...base, price: 0.71 }).reason, "above-trigger");
  assert.equal(R.shieldDecision({ ...base, price: 0.70 }).act, true);
  assert.equal(R.shieldDecision({ ...base, price: 0.5 }).act, true);
});

test("Shield spends at most 20% of the reserve", () => {
  const d = R.shieldDecision({ ...base, price: 0.6 });
  assert.equal(d.spend, 200_000_000n);
  const capped = R.shieldDecision({ ...base, price: 0.6, capLamports: 50_000_000n });
  assert.equal(capped.spend, 50_000_000n);
  assert.equal(R.shieldDecision({ ...base, price: 0.6, reserve: 4n }).reason, "too-small");
  assert.equal(R.shieldDecision({ ...base, price: 0.6, reserve: 0n }).reason, "empty-reserve");
});

test("Shield waits one hour between buys", () => {
  assert.equal(R.shieldDecision({ ...base, price: 0.6, lastBuyAt: NOW - 59 * 60000 }).reason, "cooldown");
  assert.equal(R.shieldDecision({ ...base, price: 0.6, lastBuyAt: NOW - 60 * 60000 }).act, true);
});

test("Shield never acts on a stale price", () => {
  assert.equal(R.shieldDecision({ ...base, price: 0.6, priceAt: NOW - 121_000 }).reason, "stale-price");
  assert.equal(R.shieldDecision({ ...base, price: 0.6, priceAt: NOW - 120_000 }).act, true);
  assert.equal(R.shieldDecision({ ...base, price: 0.6, priceAt: NaN }).reason, "stale-price");
});

test("distance to trigger runs 0..1", () => {
  assert.equal(R.distanceToTrigger(1, 1), 0);
  assert.equal(R.distanceToTrigger(0.85, 1).toFixed(3), "0.500");
  assert.equal(R.distanceToTrigger(0.7, 1).toFixed(6), "1.000000");
  assert.equal(R.distanceToTrigger(0.1, 1), 1);
  assert.equal(R.pctFromHigh(0.75, 1), -25);
});

/* ---------------- memos ---------------- */
test("memo formats", () => {
  assert.equal(R.memo.diamond(COIN, 3, 123n), `facet:diamond:${COIN}:3:123`);
  assert.equal(R.memo.shield(COIN, 5000n), `facet:shield:${COIN}:5000`);
  assert.equal(R.memo.burn(COIN, 0n), `facet:burn:${COIN}:0`);
  assert.throws(() => R.memo.diamond("not-a-mint", 1, 1n));
  assert.throws(() => R.memo.diamond(COIN, 0, 1n));
  assert.throws(() => R.memo.shield(COIN, -1n));
});

test("memo round trip and RPC memo field", () => {
  const m = R.parseMemo(R.memo.diamond(COIN, 12, 987654321n));
  assert.deepEqual(m, { kind: "diamond", coin: COIN, round: 12, lamports: 987654321n });
  assert.deepEqual(R.parseMemo(`[52] facet:burn:${COIN}:42`), { kind: "burn", coin: COIN, lamports: 42n });
  assert.equal(R.parseMemo("facet:diamond:" + COIN + ":0:1"), null);
  assert.equal(R.parseMemo("facet:mint:" + COIN + ":1"), null);
  assert.equal(R.parseMemo("hello"), null);
  assert.equal(R.parseMemo("facet:shield:" + COIN + ":01"), null);
  const many = R.parseMemoField(`[10] something; [55] facet:shield:${COIN}:7`);
  assert.deepEqual(many, [{ kind: "shield", coin: COIN, lamports: 7n }]);
});

/* ---------------- ledger ---------------- */
test("ledger groups by round and totals", () => {
  const s = "2026-11-28T00:00:00Z";
  const t = iso => at(iso) / 1000;
  const L = R.buildLedger([
    { sig: "a", blockTime: t("2026-11-28T06:00:20Z"), kind: "diamond", coin: COIN, round: 1, lamports: 100n, wallets: 20 },
    { sig: "b", blockTime: t("2026-11-28T06:00:25Z"), kind: "diamond", coin: COIN, round: 1, lamports: 50n, wallets: 7 },
    { sig: "c", blockTime: t("2026-11-28T06:01:00Z"), kind: "burn", coin: COIN, lamports: 30n, burnedRaw: 5_000_000n },
    { sig: "d", blockTime: t("2026-11-28T09:00:00Z"), kind: "shield", coin: COIN, lamports: 9n, burnedRaw: 1_000_000n },
    { sig: "d", blockTime: t("2026-11-28T09:00:00Z"), kind: "shield", coin: COIN, lamports: 9n, burnedRaw: 1_000_000n }
  ], s);
  assert.equal(L.rows.length, 2);
  const r1 = L.rows.find(r => r.round === 1);
  assert.equal(r1.diamond, 150n);
  assert.equal(r1.wallets, 27);
  assert.equal(r1.burnedRaw, 5_000_000n);
  const r2 = L.rows.find(r => r.round === 2);
  assert.equal(r2.shield, 9n, "duplicate signatures count once");
  assert.equal(L.totals.diamond, 150n);
  assert.equal(L.totals.shield, 9n);
  assert.equal(L.totals.burnedRaw, 6_000_000n);
  assert.equal(r1.closesAt, at("2026-11-28T06:00:00Z"));
});

/* ---------------- ledger transaction parsing ---------------- */
const KEEPER = "Fac3tKeeper1111111111111111111111111111111";
const memoIx = text => ({ program: "spl-memo", programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", parsed: text });
const transfer = (source, destination, lamports) => ({ program: "system", parsed: { type: "transfer", info: { source, destination, lamports } } });
const txOf = (payer, instructions, inner = []) => ({
  blockTime: 1795867200, meta: { err: null, innerInstructions: inner.length ? [{ index: 0, instructions: inner }] : [] },
  transaction: { message: { accountKeys: [{ pubkey: payer, signer: true, writable: true }], instructions } }
});

test("ledger parser reads Diamond amounts from the transfers, not the memo", () => {
  const tx = txOf(KEEPER, [
    transfer(KEEPER, "A".repeat(32), 10_000), transfer(KEEPER, "B".repeat(32), 20_000),
    memoIx(R.memo.diamond(COIN, 2, 999_999n))
  ]);
  const [a] = R.parseLedgerTx("sig1", tx, KEEPER);
  assert.equal(a.kind, "diamond");
  assert.equal(a.round, 2);
  assert.equal(a.lamports, "30000");
  assert.equal(a.wallets, 2);
});

test("ledger parser counts burns signed by the Facet wallet", () => {
  const burn = { program: "spl-token", parsed: { type: "burnChecked", info: { mint: COIN, authority: KEEPER, account: "x", tokenAmount: { amount: "5000000", decimals: 6 } } } };
  const foreign = { program: "spl-token", parsed: { type: "burn", info: { mint: COIN, authority: "Other111111111111111111111111111111111111", amount: "7" } } };
  const tx = txOf(KEEPER, [memoIx(R.memo.burn(COIN, 123n))], [burn, foreign]);
  const [a] = R.parseLedgerTx("sig2", tx, KEEPER);
  assert.equal(a.kind, "burn");
  assert.equal(a.lamports, "123");
  assert.equal(a.burnedRaw, "5000000");
  assert.equal(a.decimals, 6);
});

test("ledger parser ignores memos in transactions the Facet wallet did not pay for", () => {
  const spoof = txOf("Spoofer11111111111111111111111111111111111", [transfer("Spoofer11111111111111111111111111111111111", KEEPER, 1), memoIx(R.memo.diamond(COIN, 1, 10n ** 12n))]);
  assert.deepEqual(R.parseLedgerTx("sig3", spoof, KEEPER), []);
  const failed = txOf(KEEPER, [memoIx(R.memo.shield(COIN, 1n))]); failed.meta.err = { InstructionError: [0, "Custom"] };
  assert.deepEqual(R.parseLedgerTx("sig4", failed, KEEPER), []);
  assert.deepEqual(R.parseLedgerTx("sig5", txOf(KEEPER, [memoIx("gm")]), KEEPER), []);
});
