import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// These load the keeper's own modules; they need keeper/node_modules (npm install in keeper/).
const haveDeps = fs.existsSync(fileURLToPath(new URL("../keeper/node_modules/@solana/web3.js", import.meta.url)));
const opts = { skip: haveDeps ? false : "run npm install in keeper/ first" };

test("Diamond batches fit one transaction, stay under the per-tx cap, and pay each wallet once", opts, async () => {
  process.env.KEEPER_PUBKEY = "11111111111111111111111111111112";
  const { Keypair, PublicKey } = await import("../keeper/lib/chain.js");
  const { batchPayouts } = await import("../keeper/lib/diamond.js");
  const payer = Keypair.generate().publicKey;
  const coin = "j7rb8j5kTsv1imzHGn5Vqf5tJKxvjVTCwED6JHKmeme";
  const payouts = Array.from({ length: 97 }, (_, i) => ({ owner: Keypair.generate().publicKey.toBase58(), lamports: BigInt(10_000 + i) }));
  const batches = batchPayouts(payouts, payer, coin, 12, 10n ** 18n);
  const owners = batches.flatMap(b => b.wallets.map(w => w.owner));
  assert.equal(owners.length, 97);
  assert.equal(new Set(owners).size, 97, "no wallet twice");
  assert.ok(batches.every(b => b.wallets.length >= 1 && b.wallets.length <= 20));
  const total = batches.reduce((s, b) => s + b.wallets.reduce((t, w) => t + BigInt(w.lamports), 0n), 0n);
  assert.equal(total, payouts.reduce((s, p) => s + p.lamports, 0n));
  // a tight cap splits batches further
  const capped = batchPayouts(payouts.map(p => ({ ...p, lamports: 1_000_000n })), payer, coin, 12, 3_000_000n);
  assert.ok(capped.every(b => b.wallets.reduce((t, w) => t + BigInt(w.lamports), 0n) <= 3_000_000n));
  assert.ok(PublicKey);
});

test("the keeper and the site read the same rule", opts, async () => {
  const { config, Rules } = await import("../keeper/config.js");
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const m = html.match(/rule:\s*\{([\s\S]*?)\}\s*\n\s*\};/);
  assert.ok(m, "FACET_CONFIG.rule found");
  const siteRule = Function(`return {${m[1]}}`)();
  for (const [k, v] of Object.entries(siteRule)) assert.equal(config.rule[k], v, `rule.${k}`);
  assert.equal(Rules.DEFAULT_RULE.feeBps, config.rule.diamondBps + config.rule.shieldBps + config.rule.triangleBps);
});
