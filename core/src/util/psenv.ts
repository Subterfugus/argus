/**
 * Every PowerShell core starts is Windows PowerShell 5.1 (powershell.exe). When Argus itself was started from
 * PowerShell 7 (a terminal, a script, the installer run from pwsh), it inherits pwsh's PSModulePath, which puts
 * PowerShell 7's own module folders first. 5.1 then finds pwsh's Microsoft.PowerShell.Utility, can't load it, and
 * cmdlets like Get-FileHash are "not recognized" (seen 2026-11-25: Proton's pass-cli installer failed on it).
 * pwsh strips its folders itself only when it starts powershell.exe directly, not through node or cmd.
 */

/** PSModulePath without PowerShell 7's folders (…\PowerShell\Modules, …\PowerShell\7\Modules); 5.1's are kept. */
export function windowsPsModulePath(value: string): string {
  return value
    .split(";")
    .filter((p) => p.trim() && !/[\\/]PowerShell[\\/](?:\d+(?:-preview)?[\\/])?Modules[\\/]?$/i.test(p.trim()))
    .join(";");
}

/** Clean this process's PSModulePath once at start, so every child powershell.exe inherits a 5.1-safe one. */
export function cleanPsModulePath(env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== "win32") return;
  const key = Object.keys(env).find((k) => k.toLowerCase() === "psmodulepath");
  if (!key) return;
  const cleaned = windowsPsModulePath(env[key] ?? "");
  // Empty: let powershell.exe build its default.
  if (cleaned) env[key] = cleaned;
  else delete env[key];
}
