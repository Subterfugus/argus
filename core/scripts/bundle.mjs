// Produce the packaged layout Tauri ships (protocol CORE PROCESS CONTRACT):
//   desktop/src-tauri/resources/core/{node.exe, core.mjs, node_modules/<native deps>, assets/…}
// Then verify it actually starts: resources/core/node.exe resources/core/core.mjs --data-dir <tmp>
// must print `JARVIS_CORE_READY <port>`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const out = path.resolve(root, "..", "desktop", "src-tauri", "resources", "core");
const NODE_EXE = process.env.JARVIS_NODE_EXE || "C:\\Program Files\\nodejs\\node.exe";

// Native packages and the files each needs at runtime (everything else is in core.mjs).
const NATIVE = {
  "sherpa-onnx-node": (f) => f.endsWith(".js") || f === "package.json" || f === "LICENSE",
  "sherpa-onnx-win-x64": (f) => /\.(dll|node|js)$/.test(f) || f === "package.json" || f === "LICENSE",
  // Google Voice calls: the whole package (it reads its own files at runtime), minus type declarations.
  "playwright-core": (f) => !f.endsWith(".d.ts"),
};

function copyDir(src, dst, filter, rel = "") {
  fs.mkdirSync(dst, { recursive: true });
  let n = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (/^(test|tests|examples|docs?|\.github)$/i.test(e.name)) continue;
      n += copyDir(s, d, filter, r);
    } else if (filter(r)) {
      fs.copyFileSync(s, d);
      n += fs.statSync(d).size;
    }
  }
  return n;
}

const t0 = Date.now();
const dist = path.join(root, "dist", "core.mjs");
if (!fs.existsSync(dist)) throw new Error("dist/core.mjs missing — run `npm run build` first");
if (!fs.existsSync(NODE_EXE)) throw new Error(`node.exe not found at ${NODE_EXE} (set JARVIS_NODE_EXE)`);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(NODE_EXE, path.join(out, "node.exe"));
fs.copyFileSync(dist, path.join(out, "core.mjs"));
// A package.json marks the folder as ESM and records versions for support.
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
const nativeVersions = Object.fromEntries(Object.keys(NATIVE).map((n) => [n, lock.packages?.[`node_modules/${n}`]?.version ?? "?"]));
fs.writeFileSync(path.join(out, "package.json"), JSON.stringify({ name: "jarvis-core", version: pkg.version, private: true, type: "module", main: "core.mjs", nativeDependencies: nativeVersions }, null, 2));

let nativeBytes = 0;
for (const [name, filter] of Object.entries(NATIVE)) {
  const src = path.join(root, "node_modules", name);
  if (!fs.existsSync(src)) throw new Error(`missing native dependency ${name}; run npm install`);
  nativeBytes += copyDir(src, path.join(out, "node_modules", name), filter);
}
const assetsSrc = path.join(root, "assets");
if (fs.existsSync(assetsSrc)) copyDir(assetsSrc, path.join(out, "assets"), () => true);
// The guide (docs/guide): the chapters the apps show and Argus reads (core/src/guide.ts looks in assets/guide).
const guideSrc = path.resolve(root, "..", "docs", "guide");
const guideFiles = fs.readdirSync(guideSrc).filter((f) => f.endsWith(".md"));
if (!guideFiles.length) throw new Error("docs/guide has no chapters");
fs.mkdirSync(path.join(out, "assets", "guide"), { recursive: true });
for (const f of guideFiles) fs.copyFileSync(path.join(guideSrc, f), path.join(out, "assets", "guide", f));

const size = (p) => (fs.statSync(p).size / 1048576).toFixed(1);
console.log(`bundle → ${out}`);
console.log(`  node.exe ${size(path.join(out, "node.exe"))} MB, core.mjs ${size(path.join(out, "core.mjs"))} MB, native deps ${(nativeBytes / 1048576).toFixed(1)} MB`);

// ── verify the packaged layout starts ──
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-bundle-verify-"));
const child = spawn(path.join(out, "node.exe"), [path.join(out, "core.mjs"), "--data-dir", tmp, "--port", "0", "--remote-port", "0", "--no-llm"], {
  cwd: os.tmpdir(), // must not depend on the repo's node_modules
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
  env: { ...process.env, NODE_PATH: "" },
});
let stderr = "";
child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
const port = await new Promise((resolve, reject) => {
  let buf = "";
  const timer = setTimeout(() => reject(new Error("no ready line within 45 s\n" + stderr.slice(-3000))), 45_000);
  child.stdout.setEncoding("utf8").on("data", (d) => {
    buf += d;
    const m = buf.match(/^JARVIS_CORE_READY (\d+)$/m);
    if (m) {
      clearTimeout(timer);
      resolve(Number(m[1]));
    }
  });
  child.on("exit", (c) => reject(new Error(`bundled core exited with ${c}\n${stderr.slice(-3000)}`)));
});
const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
// Give the voice pipeline a moment to load sherpa from the bundled node_modules, then check the logs.
await new Promise((r) => setTimeout(r, 4000));
const token = fs.readFileSync(path.join(tmp, "local-token"), "utf8").trim();
await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST", headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
await new Promise((r) => {
  if (child.exitCode !== null) return r();
  child.once("exit", r);
  setTimeout(() => {
    child.kill();
    r();
  }, 10_000);
});
const sherpaErr = /sherpa|ERR_DLOPEN|Cannot find module/i.test(stderr) && /"level":"error"/.test(stderr) ? stderr.split("\n").filter((l) => /"level":"error"/.test(l)).slice(0, 3).join("\n") : "";
console.log(`verified: JARVIS_CORE_READY ${port}, /health ${JSON.stringify(health)}${sherpaErr ? `\n  WARNING (native load):\n${sherpaErr}` : ""}`);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
if (sherpaErr) process.exitCode = 1;
