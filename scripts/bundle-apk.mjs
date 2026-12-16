// Put the release APK into the desktop app (desktop/src-tauri/resources/android/), so a main PC can hand
// it to paired phones ("update from my main PC", core/src/updates.ts). Runs before the Tauri build.
//
// The APK must be built first (android: ./gradlew assembleRelease) and match build.gradle.kts's
// versionName, so a release never ships a stale phone app. It must also be signed with the release
// certificate: a debug-signed APK would ship in the installer and on GitHub, and phones refuse to update
// over the installed app with it. JARVIS_SKIP_APK=1 builds without one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * SHA-256 of the certificate Argus releases are signed with (CN=Jarvis, O=Jarvis, C=US: the name before 1.20), read from the 1.8.1
 * release APK with `apksigner verify --print-certs`. Phones only accept updates signed with this one. If the
 * signing key is ever replaced on purpose, put the new certificate's digest here.
 */
export const RELEASE_CERT_SHA256 = "d9c0852fa32fe4c82deca95b2e6edcb433b8cab0f4c309985e4fbc0d17469d25";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "desktop", "src-tauri", "resources", "android");
const apkOut = path.join(outDir, "Argus.apk");
const infoOut = path.join(outDir, "apk.json");
const built = path.join(root, "android", "app", "build", "outputs", "apk", "release");

function fail(msg) {
  console.error(`bundle-apk: ${msg}`);
  process.exit(1);
}

/** apksigner.jar from the newest installed Android build-tools (ANDROID_HOME, ANDROID_SDK_ROOT or the default SDK). */
export function findApksigner(env = process.env) {
  const sdks = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Android", "Sdk"), path.join(os.homedir(), "Android", "Sdk"), path.join(os.homedir(), "Library", "Android", "sdk")].filter(Boolean);
  for (const sdk of sdks) {
    const bt = path.join(sdk, "build-tools");
    let versions = [];
    try {
      versions = fs.readdirSync(bt).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    } catch {
      continue;
    }
    for (const v of versions) {
      const jar = path.join(bt, v, "lib", "apksigner.jar");
      if (fs.existsSync(jar)) return jar;
    }
  }
  return null;
}

function javaExe(env = process.env) {
  const exe = process.platform === "win32" ? "java.exe" : "java";
  if (env.JAVA_HOME && fs.existsSync(path.join(env.JAVA_HOME, "bin", exe))) return path.join(env.JAVA_HOME, "bin", exe);
  return "java";
}

/** The signing certificates' SHA-256 digests (lower-case hex) and DNs of an APK, read with apksigner. */
export function apkSigners(apk, env = process.env) {
  const jar = findApksigner(env);
  if (!jar) throw new Error("couldn't find apksigner (Android build-tools). Set ANDROID_HOME to the Android SDK.");
  const r = spawnSync(javaExe(env), ["-jar", jar, "verify", "--print-certs", apk], { encoding: "utf8", windowsHide: true });
  if (r.error) throw new Error(`couldn't run apksigner: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`apksigner says the APK isn't validly signed: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}`);
  const digests = [...r.stdout.matchAll(/certificate SHA-256 digest: ([0-9a-f]{64})/gi)].map((m) => m[1].toLowerCase());
  const dns = [...r.stdout.matchAll(/certificate DN: (.+)/g)].map((m) => m[1].trim());
  if (!digests.length) throw new Error("apksigner listed no signing certificate");
  return { digests, dns };
}

/** Throws unless the APK is signed only with the release certificate. */
export function checkReleaseSigned(apk, env = process.env) {
  const { digests, dns } = apkSigners(apk, env);
  if (dns.some((d) => /Android Debug/i.test(d))) throw new Error("the APK is signed with the Android debug key, not the Argus release key. Build it with the release keys (see android/app/build.gradle.kts).");
  if (digests.some((d) => d !== RELEASE_CERT_SHA256)) throw new Error(`the APK is signed with a certificate that isn't the Argus release one (${digests.join(", ")}); phones would refuse it as an update.`);
}

function main() {
  fs.mkdirSync(outDir, { recursive: true });
  if (process.env.JARVIS_SKIP_APK === "1") {
    fs.rmSync(apkOut, { force: true });
    fs.rmSync(infoOut, { force: true });
    console.log("bundle-apk: skipped (JARVIS_SKIP_APK=1); this build won't offer phone updates");
    process.exit(0);
  }

  const gradle = fs.readFileSync(path.join(root, "android", "app", "build.gradle.kts"), "utf8");
  const want = /versionName\s*=\s*"([^"]+)"/.exec(gradle)?.[1];
  if (!want) fail("couldn't read versionName from android/app/build.gradle.kts");

  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(built, "output-metadata.json"), "utf8"));
  } catch {
    fail(`no release APK. Build it first: cd android && ./gradlew assembleRelease (or set JARVIS_SKIP_APK=1)`);
  }
  const el = meta.elements?.find((e) => e.outputFile?.endsWith(".apk"));
  if (!el) fail("output-metadata.json lists no APK");
  if (el.versionName !== want) fail(`the built APK is ${el.versionName} but build.gradle.kts says ${want}. Rebuild it: cd android && ./gradlew assembleRelease`);
  const src = path.join(built, el.outputFile);
  if (!fs.existsSync(src)) fail(`${src} is missing`);
  try {
    checkReleaseSigned(src);
  } catch (e) {
    fail(e.message);
  }

  fs.copyFileSync(src, apkOut);
  fs.writeFileSync(infoOut, JSON.stringify({ versionName: el.versionName, versionCode: el.versionCode }) + "\n");
  console.log(`bundle-apk: Argus.apk ${el.versionName} (${el.versionCode}), signed with the release key, ${(fs.statSync(apkOut).size / 1048576).toFixed(1)} MB`);
}

if (import.meta.main) main();
