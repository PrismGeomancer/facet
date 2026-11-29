// All keeper state in one JSON file, written atomically (temp file, fsync, rename), so a crash
// can never leave half a state behind and every balance change lands together with the
// status change that caused it. Lamports are stored as decimal strings.
import fs from "node:fs";
import path from "node:path";
import { config, DRY } from "../config.js";

// dry runs keep their own file, so they can never change what a live run will do
const FILE = () => path.join(config.stateDir, DRY ? "state.dry.json" : "state.json");

const EMPTY = () => ({
  version: 1,
  startedAt: "",
  buckets: {},   // coin -> { diamond, shield, triangle } lamports
  claims: {},    // id -> { pool, coin, status, sig, lastValidBlockHeight, amount, credited }
  rounds: {},    // round -> { closesAt, coins: { coin -> { diamond, triangle } } }
  shield: {},    // coin -> { lastBuyAt, current }
  prices: {},    // coin -> [[t, price], ...] samples for the 24h high
  actions: []    // ledger actions written to ledger.json
});

export function load() {
  try { return Object.assign(EMPTY(), JSON.parse(fs.readFileSync(FILE(), "utf8"))); }
  catch (e) { if (e.code === "ENOENT") return EMPTY(); throw e; }
}

export function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const json = JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1);
  const fd = fs.openSync(tmp, "w");
  try { fs.writeSync(fd, json); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const d = fs.openSync(path.dirname(file), "r"); fs.fsyncSync(d); fs.closeSync(d); } catch { /* directory fsync is best effort */ }
}

export function saver(state) {
  return () => writeAtomic(FILE(), state);
}

export function bucket(state, coin) {
  if (!state.buckets[coin]) state.buckets[coin] = { diamond: "0", shield: "0", triangle: "0" };
  return state.buckets[coin];
}
export const big = v => BigInt(v || 0);
export function addTo(b, key, lamports) { b[key] = (big(b[key]) + BigInt(lamports)).toString(); }
export function takeFrom(b, key, lamports) {
  const next = big(b[key]) - BigInt(lamports);
  if (next < 0n) throw new Error(`bucket ${key} would go negative`);
  b[key] = next.toString();
}

// keep the file small: drop finished rounds older than two days, price samples older than 24h
export function prune(state, now) {
  const rounds = Object.keys(state.rounds).map(Number).sort((a, b) => a - b);
  for (const r of rounds) {
    const rd = state.rounds[r];
    const done = Object.values(rd.coins || {}).every(c => c.diamond && c.diamond.status === "done" && c.triangle && c.triangle.status === "done");
    if (done && now - rd.closesAt > 2 * 86400e3) delete state.rounds[r];
  }
  for (const [coin, list] of Object.entries(state.prices)) state.prices[coin] = list.filter(([t]) => now - t <= 86400e3);
  if (state.actions.length > 20000) state.actions = state.actions.slice(-20000);
}
