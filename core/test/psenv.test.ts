import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { cleanPsModulePath, windowsPsModulePath } from "../src/util/psenv.ts";

const PWSH7 = [
  "C:\\Users\\U\\Documents\\PowerShell\\Modules",
  "C:\\Program Files\\PowerShell\\Modules",
  "c:\\program files\\powershell\\7\\Modules",
  "C:\\Program Files\\WindowsPowerShell\\Modules",
  "C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules",
  "D:\\Tools\\MyModules",
].join(";");

test("PowerShell 7's module folders are dropped, 5.1's and others kept", () => {
  assert.equal(windowsPsModulePath(PWSH7), "C:\\Program Files\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules;D:\\Tools\\MyModules");
  assert.equal(windowsPsModulePath("C:\\Program Files\\PowerShell\\7-preview\\Modules\\;;"), "");
  const env: NodeJS.ProcessEnv = { PSModulePath: "C:\\Program Files\\PowerShell\\Modules" };
  cleanPsModulePath(env);
  if (process.platform === "win32") assert.equal(env.PSModulePath, undefined);
});

/**
 * Loads Microsoft.PowerShell.Utility by name (what 5.1 does on the first Get-FileHash: the first folder of that name
 * on PSModulePath wins) and runs Get-FileHash. Not `Get-Command Get-FileHash`: that analyses every module on the path
 * ahead of 5.1's own folder (Program Files\WindowsPowerShell\Modules comes first), which on the CI runner (many
 * modules, no analysis cache on a fresh machine) took 30 s on passing runs and passed 60 s on a loaded one
 * (2026-12-15), killing powershell.exe before it printed anything.
 */
const UTILITY_CHECK =
  "Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop; (Get-Module Microsoft.PowerShell.Utility).Path; (Get-FileHash -InputStream ([IO.MemoryStream]::new()) -Algorithm SHA256).Hash";
const EMPTY_SHA256 = /E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855/;

test("powershell.exe finds Get-FileHash with a cleaned path inherited from pwsh", { skip: process.platform !== "win32" }, () => {
  const real = process.env.PSModulePath ?? "";
  const pwshFirst = `${process.env.USERPROFILE}\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\Modules;c:\\program files\\powershell\\7\\Modules;${real}`;
  const run = (PSModulePath: string) => {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", UTILITY_CHECK], { env: { ...process.env, PSModulePath }, encoding: "utf8", windowsHide: true, timeout: 60_000 });
    return { out: r.stdout ?? "", why: `exit ${r.status}${r.error ? `, ${r.error.message}` : ""}\n${r.stderr ?? ""}` };
  };
  const env: NodeJS.ProcessEnv = { PSModulePath: pwshFirst };
  cleanPsModulePath(env);
  const cleaned = run(env.PSModulePath ?? "");
  assert.match(cleaned.out, /WindowsPowerShell\\v1\.0\\Modules\\Microsoft\.PowerShell\.Utility/i, cleaned.why);
  assert.match(cleaned.out, EMPTY_SHA256, cleaned.why);
  // The check does see the bug: with pwsh's folders left in, 5.1 loads PowerShell 7's Utility and has no Get-FileHash.
  if (fs.existsSync("C:\\Program Files\\PowerShell\\7\\Modules\\Microsoft.PowerShell.Utility")) assert.doesNotMatch(run(pwshFirst).out, EMPTY_SHA256);
});
