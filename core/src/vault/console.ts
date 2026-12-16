/**
 * The console windows Argus opens for the owner (Settings → Passwords): Proton's installer, `pass-cli login`, and
 * `pass-cli session unlock`. The owner types into them; Argus never sees what is typed and never types into them.
 *
 * Each runs a short PowerShell script (passed with -EncodedCommand, so no quoting can break out) in its own window,
 * opened with `start /wait` from cmd so core learns when the window closes (then it checks Proton Pass again).
 */
import { spawn } from "node:child_process";

export type ConsoleKind = "install" | "signIn" | "unlock";
/** Opens one; `closed` runs when the window is gone. Tests pass a stand-in. */
export type ConsoleOpener = (kind: ConsoleKind, passCli: string[], closed: () => void) => void;

export const INSTALLER_URL = "https://proton.me/download/pass-cli/install.ps1";

/** A literal for a PowerShell single-quoted string. */
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** The script each window runs. Exported for tests (no window is opened there). */
export function consoleScript(kind: ConsoleKind, passCli: string[]): string {
  const call = (args: string) => `& ${passCli.map(psq).join(" ")} ${args}`;
  const end = "Write-Host ''; Read-Host 'Done. Press Enter to close this window' | Out-Null";
  switch (kind) {
    case "install":
      return [
        "$ErrorActionPreference = 'Stop'",
        "Write-Host 'Installing the Proton Pass command line (pass-cli) with Proton''s own installer:'",
        `Write-Host ${psq(INSTALLER_URL)}`,
        "Write-Host ''",
        "$f = Join-Path $env:TEMP 'proton-pass-cli-install.ps1'",
        `try { Invoke-WebRequest -UseBasicParsing -Uri ${psq(INSTALLER_URL)} -OutFile $f; & $f } catch { Write-Host $_ -ForegroundColor Red }`,
        "Remove-Item $f -ErrorAction SilentlyContinue",
        "Write-Host ''",
        "Write-Host 'Next: Sign in, in Argus Settings -> Passwords.'",
        end,
      ].join("\n");
    case "signIn":
      return [
        "Write-Host 'Sign in to Proton Pass for Argus.'",
        "Write-Host 'Open the link pass-cli prints in your browser and finish signing in there.'",
        "Write-Host 'If your account has a Proton Pass extra password, type it here when asked. Argus never sees it.'",
        "Write-Host ''",
        call("login"),
        "Write-Host ''",
        call("info"),
        end,
      ].join("\n");
    case "unlock":
      return ["Write-Host 'Unlock Proton Pass: type your lock code when asked. Argus never sees it.'", "Write-Host ''", call("session unlock"), end].join("\n");
  }
}

const TITLES: Record<ConsoleKind, string> = { install: "Install Proton Pass CLI", signIn: "Sign in to Proton Pass", unlock: "Unlock Proton Pass" };

export const openConsole: ConsoleOpener = (kind, passCli, closed) => {
  const encoded = Buffer.from(consoleScript(kind, passCli), "utf16le").toString("base64");
  const line = `start "${TITLES[kind]}" /wait powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
  const child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { windowsVerbatimArguments: true, windowsHide: true, stdio: "ignore" });
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    closed();
  };
  child.on("exit", finish);
  child.on("error", finish);
  child.unref();
};
