// Bundles launch.mjs and its pinned dependencies into ../assets/launch.js (one ES module, loaded on demand).
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));

await build({
  entryPoints: [path.join(here, "launch.mjs")],
  outfile: path.join(here, "..", "assets", "launch.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  legalComments: "eof",
  inject: [path.join(here, "shims.mjs")],
  define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
  alias: { fs: path.join(here, "empty.mjs"), path: path.join(here, "empty.mjs"), os: path.join(here, "empty.mjs") },
  logLevel: "info"
});
