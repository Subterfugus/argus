// Checks a checkout before a release (info.md → Releasing): every version spot agrees, typecheck and the core
// tests pass, and the bundled phone APK is signed with the release certificate (the same check bundle-apk.mjs
// makes before it copies one in).
//
//   node scripts/release-check.mjs [--no-tests] [--apk <path>] [--require-apk]
//
// --no-tests     skip `npm run typecheck` and the core tests
// --apk <path>   the APK to check (default desktop/src-tauri/resources/android/Argus.apk)
// --require-apk  fail when there is no APK (default: skipped with a note)
//
// Exits non-zero if anything failed; a summary is printed at the end.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { checkReleaseSigned } from "./bundle-apk.mjs";

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const apkArg = args.indexOf("--apk");
if (apkArg >= 0 && !args[apkArg + 1]) {
  console.error("release-check: --apk needs a path");
  process.exit(2);
}
const apkPath = apkArg >= 0 ? path.resolve(args[apkArg + 1]) : path.join(root, "desktop", "src-tauri", "resources", "android", "Argus.apk");

/** @type {{ name: string, ok: boolean | null, note: string }[]} */
const results = [];
const record = (name, ok, note = "") => results.push({ name, ok, note });

// ---- versions ----

const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const json = (rel) => JSON.parse(read(rel));

/** Each spot: where it is, and a function returning its version (or throwing when it can't be read). */
const spots = [
  ["package.json", () => json("package.json").version],
  ["core/package.json", () => json("core/package.json").version],
  ["desktop/package.json", () => json("desktop/package.json").version],
  ["protocol/package.json", () => json("protocol/package.json").version],
  ["package-lock.json (top)", () => json("package-lock.json").version],
  ['package-lock.json packages[""]', () => json("package-lock.json").packages[""].version],
  ["core/package-lock.json (top)", () => json("core/package-lock.json").version],
  ['core/package-lock.json packages[""]', () => json("core/package-lock.json").packages[""].version],
  ['core/package-lock.json packages["../protocol"]', () => json("core/package-lock.json").packages["../protocol"].version],
  ["desktop/package-lock.json (top)", () => json("desktop/package-lock.json").version],
  ['desktop/package-lock.json packages[""]', () => json("desktop/package-lock.json").packages[""].version],
  ["core/src/core.ts CORE_VERSION", () => /export const CORE_VERSION = "([^"]+)"/.exec(read("core/src/core.ts"))?.[1]],
  ["desktop/src-tauri/Cargo.toml [package]", () => /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m.exec(read("desktop/src-tauri/Cargo.toml"))?.[1]],
  ["desktop/src-tauri/Cargo.lock jarvis-desktop", () => /\[\[package\]\]\r?\nname = "jarvis-desktop"\r?\nversion = "([^"]+)"/.exec(read("desktop/src-tauri/Cargo.lock"))?.[1]],
  ["desktop/src-tauri/tauri.conf.json", () => json("desktop/src-tauri/tauri.conf.json").version],
  ["android/app/build.gradle.kts versionName", () => /versionName\s*=\s*"([^"]+)"/.exec(read("android/app/build.gradle.kts"))?.[1]],
];

const rows = spots.map(([where, get]) => {
  try {
    const v = get();
    return { where, version: typeof v === "string" && v ? v : null, err: v ? "" : "not found" };
  } catch (e) {
    return { where, version: null, err: e instanceof Error ? e.message.split("\n")[0] : String(e) };
  }
});
const versionCode = /versionCode\s*=\s*(\d+)/.exec(read("android/app/build.gradle.kts"))?.[1] ?? "?";

const counts = new Map();
for (const r of rows) if (r.version) counts.set(r.version, (counts.get(r.version) ?? 0) + 1);
const expected = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

const w = Math.max(...rows.map((r) => r.where.length));
console.log(`Version spots (expected ${expected ?? "?"}):\n`);
for (const r of rows) {
  const bad = !r.version || r.version !== expected;
  console.log(`  ${bad ? "✗" : "✓"} ${r.where.padEnd(w)}  ${r.version ?? `(${r.err})`}`);
}
console.log(`    ${"android/app/build.gradle.kts versionCode".padEnd(w)}  ${versionCode}\n`);
const mismatched = rows.filter((r) => !r.version || r.version !== expected);
record(`versions (${rows.length} spots)`, mismatched.length === 0, mismatched.length ? `differ: ${mismatched.map((r) => `${r.where} = ${r.version ?? r.err}`).join("; ")}` : `all ${expected}, versionCode ${versionCode}`);

// ---- the guide ----

// The in-app guide (docs/guide) has to say what this version added: its last chapter needs a "## X.Y.Z" entry.
// (core/test/guide.test.ts checks the rest: links, the Settings pages and settings it names.)
{
  let note = "";
  let ok = false;
  try {
    const file = fs.readdirSync(path.join(root, "docs", "guide")).find((f) => /whats-new\.md$/.test(f));
    if (!file) note = "docs/guide has no whats-new chapter";
    else if (!expected) note = "no version to look for";
    else {
      ok = read(`docs/guide/${file}`)
        .split("\n")
        .some((line) => line.trim() === `## ${expected}`);
      if (!ok) note = `docs/guide/${file} has no "## ${expected}" entry: say what this version added`;
    }
  } catch (e) {
    note = e instanceof Error ? e.message : String(e);
  }
  record("guide: What's new", ok, note);
}

// ---- typecheck and tests ----

function step(name, cmd, cmdArgs, opts) {
  console.log(`\n== ${name}\n`);
  const t0 = Date.now();
  const r = spawnSync(cmd, cmdArgs, { stdio: "inherit", windowsHide: true, ...opts });
  const secs = `${Math.round((Date.now() - t0) / 1000)} s`;
  if (r.error) record(name, false, `couldn't run: ${r.error.message}`);
  else record(name, r.status === 0, r.status === 0 ? secs : `exit ${r.status ?? r.signal}, ${secs}`);
}

if (flag("--no-tests")) {
  record("typecheck", null, "skipped (--no-tests)");
  record("core tests", null, "skipped (--no-tests)");
} else {
  // One command string through the shell (npm is npm.cmd on Windows; args beside shell: true are deprecated).
  step("typecheck", "npm run typecheck", [], { cwd: root, shell: true });
  step("core tests", process.execPath, ["--experimental-transform-types", "--no-warnings", "--test", "--test-timeout=90000", "test/**/*.test.ts"], { cwd: path.join(root, "core") });
}

// ---- the phone APK ----

if (!fs.existsSync(apkPath)) {
  record("APK signature", flag("--require-apk") ? false : null, `no APK at ${path.relative(root, apkPath) || apkPath}${flag("--require-apk") ? "" : " (skipped; --require-apk makes this a failure)"}`);
} else {
  try {
    checkReleaseSigned(apkPath);
    record("APK signature", true, `${path.relative(root, apkPath)}: signed with the Argus release certificate`);
  } catch (e) {
    record("APK signature", false, e instanceof Error ? e.message : String(e));
  }
  // bundle-apk.mjs writes apk.json next to the APK it copies in: its version should be this release's.
  const info = path.join(path.dirname(apkPath), "apk.json");
  if (fs.existsSync(info)) {
    try {
      const { versionName, versionCode: code } = JSON.parse(fs.readFileSync(info, "utf8"));
      const ok = versionName === expected && String(code) === versionCode;
      record("APK version (apk.json)", ok, ok ? `${versionName} (${code})` : `apk.json says ${versionName} (${code}), the release is ${expected} (${versionCode}); rebuild it`);
    } catch (e) {
      record("APK version (apk.json)", false, `unreadable: ${e instanceof Error ? e.message : e}`);
    }
  }
}

// ---- summary ----

console.log("\nSummary:\n");
const nw = Math.max(...results.map((r) => r.name.length));
for (const r of results) console.log(`  ${r.ok === null ? "-" : r.ok ? "✓" : "✗"} ${r.name.padEnd(nw)}  ${r.note}`);
const failed = results.filter((r) => r.ok === false);
console.log(failed.length ? `\nrelease-check: ${failed.length} failed` : "\nrelease-check: all good");
process.exit(failed.length ? 1 : 0);
