// Bundle core into a single ESM file: dist/core.mjs. Native addons stay external (shipped in node_modules).
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { latin1File } from "./latin1.mjs";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
// playwright-core (Google Voice calls) loads its own files at runtime, so it ships as a package too.
export const NATIVE_EXTERNALS = ["sherpa-onnx-node", "sherpa-onnx-win-x64", "playwright-core"];

const t0 = Date.now();
const result = await build({
  entryPoints: [path.join(root, "src", "main.ts")],
  outfile: path.join(root, "dist", "core.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: "linked",
  minifySyntax: true,
  legalComments: "none",
  external: NATIVE_EXTERNALS,
  // CJS dependencies call require() for node builtins; give the ESM bundle a real require.
  banner: {
    js: [
      "import { createRequire as __jvCreateRequire } from 'node:module';",
      "import { fileURLToPath as __jvFileURLToPath } from 'node:url';",
      "import { dirname as __jvDirname } from 'node:path';",
      "const require = __jvCreateRequire(import.meta.url);",
      "const __filename = __jvFileURLToPath(import.meta.url);",
      "const __dirname = __jvDirname(__filename);",
    ].join("\n"),
  },
  define: { "process.env.JARVIS_CORE_VERSION": JSON.stringify(pkg.version) },
  logLevel: "warning",
  metafile: true,
});
const out = path.join(root, "dist", "core.mjs");
// One character above U+00FF makes V8 hold the whole source as a two-byte string (+13 MB of heap): see latin1.mjs.
const l1 = latin1File(out);
const kb = Math.round(fs.statSync(out).size / 1024);
fs.writeFileSync(path.join(root, "dist", "meta.json"), JSON.stringify(result.metafile));
console.log(`built dist/core.mjs (${kb} KB, Latin-1: ${l1.comments} comment and ${l1.regex} regex characters rewritten) in ${Date.now() - t0} ms`);
