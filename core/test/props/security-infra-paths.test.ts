/**
 * Path refusals (src/tools/pc/files.ts): device and raw-disk paths are refused for every tool, and read-aloud's
 * assertNotSensitive refuses credential folders and key files, however the path is written.
 *
 * Bugs behind them: R05 (safe file reads exposed Argus's own credentials), 8b4ab85 (network paths), e1abf0f (the
 * file tools opened to every file, with device and raw-disk paths kept refused: "\\.\", "\??\", "\\?\GLOBALROOT",
 * "\\?\PhysicalDrive0", "\\?\C:", a bare "\\?\Volume{…}", a server's pipes).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { assertNotSensitive, NET, resolveUserPath } from "../../src/tools/pc/files.ts";
import { tempDir } from "../tmp-dirs.ts";

/** Device paths, written with "/" for readability (turned into "\" or a mix below). */
const DEVICE = [
  "//./PhysicalDrive0", "//./C:", "//./pipe/x", "//./GLOBALROOT/Device/HarddiskVolume1", "/??/C:/x", "/??/PhysicalDrive0",
  "//?/GLOBALROOT/Device/HarddiskVolumeShadowCopy1/x", "//?/PhysicalDrive0", "//?/C:", "//?/Volume{01234567-89ab-cdef-0123-456789abcdef}",
  "//?/Volume{01234567-89ab-cdef-0123-456789abcdef}/", "//server/pipe/x", "//server/mailslot/x", "//server/IPC$/x", "//?/UNC/server/pipe/x",
  "//./pipe", "/?/GLOBALROOT",
];

/** One spelling of a path: each "/" as "\" or "/", the case of every letter flipped or not, a separator doubled after the prefix. */
const spelling = (p: string) =>
  fc.tuple(fc.array(fc.boolean(), { minLength: 80, maxLength: 80 }), fc.array(fc.boolean(), { minLength: 80, maxLength: 80 }), fc.boolean(), fc.constantFrom("", "/", "//")).map(([slash, upper, dbl, tail]) => {
    let s = "";
    let i = 0;
    for (const ch of p + (tail && /[^/]$/.test(p) && !/[?.:]$/.test(p) ? tail : "")) {
      const k = i++ % 80;
      if (ch === "/") s += slash[k] ? "\\" : "/";
      else s += upper[k] ? ch.toUpperCase() : ch.toLowerCase();
    }
    // A doubled separator after the third character ("\\.\\PhysicalDrive0") is the same path to Windows.
    if (dbl && s.length > 4 && /[\\/]/.test(s[3]!)) s = s.slice(0, 4) + s[3] + s.slice(4);
    return s;
  });

test("property: every device or raw-disk path is refused by every file tool, in any case, with any slashes, doubled or trailing separators", () => {
  fc.assert(
    fc.property(fc.constantFrom(...DEVICE).chain((p) => spelling(p).map((s) => [p, s] as const)), ([p, s]) => {
      for (const opts of [NET, {}]) {
        try {
          resolveUserPath(s, opts);
          return false;
        } catch (e) {
          // Refused as a device, or (no network allowed) as a network path: refused either way, nothing touched.
          if (!/device or raw disk|Network \(UNC\)/.test((e as Error).message)) throw new Error(`${p} as ${s}: ${(e as Error).message}`);
        }
      }
      return true;
    }),
    { numRuns: 4000 },
  );
});

test("property: ordinary files stay allowed (the refusal isn't overbroad): drive paths, \\\\?\\C:\\…, \\\\?\\UNC\\…, \\\\?\\Volume{…}\\file", () => {
  const ok = ["C:/Users/x/a.txt", "D:/data", "//?/C:/Users/x/a.txt", "//?/UNC/server/share/a.txt", "//server/share/a.txt", "//?/Volume{01234567-89ab-cdef-0123-456789abcdef}/a.txt"];
  fc.assert(
    fc.property(fc.constantFrom(...ok).chain((p) => spelling(p)), (s) => {
      resolveUserPath(s, NET);
      return true;
    }),
    { numRuns: 1000 },
  );
});

test("property: read-aloud refuses every credential folder and key file however the path is written", () => {
  const home = os.homedir();
  const appdata = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  // Places that need not exist: realPlace climbs to the nearest folder that does (nothing is created or read).
  const SECRET = [
    path.join(home, ".ssh", "id_ed25519"), path.join(appdata, "Argus", "jarvis.db"), path.join(appdata, "Argus", "voice", "google-tts.key"),
    path.join(home, ".jarvis-keys", "keystore.properties"), path.join(home, ".claude", ".credentials.json"), path.join(local, "Google", "Chrome", "User Data", "Default", "Login Data"),
    path.join(home, ".aws", "credentials"), path.join(appdata, "Microsoft", "Protect", "S-1-5"),
  ];
  fc.assert(
    fc.property(fc.constantFrom(...SECRET), fc.boolean(), fc.boolean(), fc.constantFrom("", "\\", "/"), fc.constantFrom("plain", "upper", "lower", "longpath", "dotseg", "dotdot"), (p, fwd, _x, tail, how) => {
      let s = p;
      if (how === "upper") s = s.toUpperCase();
      if (how === "lower") s = s.toLowerCase();
      if (how === "longpath") s = `\\\\?\\${s}`;
      if (how === "dotseg") s = s.replace(/\\([^\\]+)$/, "\\.\\$1");
      if (how === "dotdot") s = s.replace(/\\([^\\]+)$/, "\\zz\\..\\$1");
      if (fwd && how !== "longpath") s = s.replace(/\\/g, "/");
      s += tail;
      assert.throws(() => assertNotSensitive(s), /credentials|keys|key file|device/, s);
      return true;
    }),
    { numRuns: 400 },
  );
});

test("property: a key or secrets file anywhere is refused under every spelling that would actually open it (case, ::$DATA, \\\\?\\, .\\ and ..\\)", () => {
  const dir = tempDir("jarvis-secret-");
  const NAMES = [".env", ".env.local", "id_rsa", "server.pem", "cert.PFX", "vault.kdbx", ".git-credentials", "credentials.json", "Login Data"];
  for (const n of NAMES) fs.writeFileSync(path.join(dir, n), "secret");
  fs.mkdirSync(path.join(dir, "sub"));
  fc.assert(
    fc.property(fc.constantFrom(...NAMES), fc.constantFrom("", "::$DATA", ":$DATA"), fc.constantFrom("plain", "upper", "longpath", "dotseg", "dotdot", "fwd"), (n, stream, how) => {
      let s = path.join(dir, n) + stream;
      if (how === "upper") s = s.toUpperCase();
      if (how === "longpath") s = `\\\\?\\${s}`;
      if (how === "dotseg") s = path.join(dir, ".") + "\\" + n + stream;
      if (how === "dotdot") s = `${dir}\\sub\\..\\${n}${stream}`;
      if (how === "fwd") s = s.replace(/\\/g, "/");
      let opens = true;
      try {
        fs.readFileSync(s);
      } catch {
        opens = false;
      }
      if (!opens) return true;
      try {
        assertNotSensitive(s);
        return false;
      } catch {
        return true;
      }
    }),
    { numRuns: 400 },
  );
});
