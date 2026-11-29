// One line per event, UTC timestamps. Never pass key material here.
export function log(...parts) {
  const msg = parts.map(p => (typeof p === "bigint" ? p.toString() : typeof p === "object" ? JSON.stringify(p, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : String(p))).join(" ");
  process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
}
export function warn(...parts) { log("WARN", ...parts); }
