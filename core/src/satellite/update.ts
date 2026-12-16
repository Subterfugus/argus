/**
 * Laptop side of "update from my main PC": ask the main PC for a newer installer, download it over the
 * pinned link, check its size and SHA-256, then hand over to a small detached script that closes Argus,
 * runs the installer silently and starts Argus again.
 *
 * Since 1.12 it also installs by itself (`tick`, every minute while linked): when nobody has touched this PC
 * for AUTO_IDLE_MS and nothing is running, or soon after a start when an offer was already waiting last time.
 * Each version is tried automatically at most AUTO_MAX times, AUTO_RETRY_MS apart (db meta `updateAttempts`);
 * the button always works. The script writes the installer's exit code to a small file that the next start
 * reads (`checkLastInstall`).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import type { DeviceUpdate, SatelliteUpdate } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";
import { compareVersions } from "../updates.ts";
import { pinnedSocket } from "./link.ts";
import { psq } from "../util/proc.ts";
import { psw } from "../util/psworker.ts";

export interface UpdaterDeps {
  log: Logger;
  appVersion: string;
  /** Installed app folder (null when running from source: can't update itself). */
  appRoot: string | null;
  /** The desktop app's process id (core's --parent-pid). */
  appPid?: number;
  mainName(): string;
  /** RPC to the main PC (rejects when the link is down). */
  call<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
  /** Where the main PC is reachable right now. */
  target(): { host: string; port: number; fp: string } | null;
  onChange(): void;
  /** Once per version: tell the user an update is ready. */
  announce(version: string): void;
  /** A toast here: an automatic update starting, a failed install reported. */
  notify?: (title: string, body: string) => void;
  /** db meta: how installs of each version went (`updateAttempts`), and the last announced one (`updateAnnounced`). */
  meta?: { get(key: string): string | null | undefined; set(key: string, value: string): void };
  /** Milliseconds since the user last touched this PC; null when not known (then no idle install). */
  idleMs?: () => number | null;
  /** A chat turn, voice or call is running here. */
  busy?: () => boolean;
  /** Stop this core's work cleanly (its own shutdown path, without exiting) before the installer replaces it. */
  shutdown?: () => Promise<void>;
  /** Folder for the download, the script and its marker and result files (default %TEMP%). */
  workDir?: string;
  now?: () => number;
  /** Tests replace starting the detached update script (gets the script's PowerShell arguments). */
  launch?: (args: string) => Promise<void>;
  /** Tests replace the hand-over (closing Argus and running the installer). */
  handOver?: (installer: string) => void;
  /** Tests replace the file the download is written to (to fill the disk). */
  openFile?: (file: string) => Writable;
}

const MAX_INSTALLER = 400 * 1024 * 1024;
/** No input for this long (and nothing running): a good moment to update. */
export const AUTO_IDLE_MS = 10 * 60_000;
/** An automatic try that failed waits this long; after AUTO_MAX tries of one version only the button is left. */
export const AUTO_RETRY_MS = 6 * 3_600_000;
export const AUTO_MAX = 3;
/** "Waiting since the last start" counts this long after the core started (later, the idle rule decides). */
const START_WINDOW_MS = 30 * 60_000;
export const RESULT_FILE = "jarvis-update.result.json";

interface Attempts {
  version: string;
  count: number;
  lastAt: number;
  error?: string;
}

export class SatelliteUpdater {
  private offer: DeviceUpdate | null = null;
  private state: SatelliteUpdate["state"] = "available";
  private progress: number | undefined;
  private detail: string | undefined;
  private busy = false;
  private announced = "";
  private readonly now: () => number;
  private readonly dir: string;
  private readonly startedAt: number;
  /** An offer was already waiting in the last run: install soon after this start. */
  private pendingAtStart: boolean;
  /** The last install didn't take (from the script's result file); told once the main PC answers. */
  private failure: { version: string; why: string } | null = null;
  private gaveUp = "";
  /** Why the automatic install under way went ahead (re-checked after the download, which can take minutes). */
  private autoWhy: "start" | "idle" = "idle";

  constructor(private d: UpdaterDeps) {
    this.now = d.now ?? Date.now;
    this.dir = d.workDir ?? os.tmpdir();
    this.startedAt = this.now();
    const prev = d.meta?.get("updateAnnounced");
    this.pendingAtStart = !!prev && compareVersions(prev, d.appVersion) > 0;
  }

  status(): SatelliteUpdate | undefined {
    if (!this.offer) return undefined;
    return {
      version: this.offer.version,
      state: this.state,
      ...(this.progress !== undefined ? { progress: this.progress } : {}),
      ...(this.detail ? { detail: this.detail } : {}),
    };
  }

  /** Ask the main PC. Quietly does nothing if it's older (no update.check) or unreachable. */
  async check(): Promise<void> {
    if (!this.busy) await this.refresh();
  }

  private async refresh(): Promise<void> {
    let offer: DeviceUpdate | null = null;
    try {
      const r = await this.d.call<{ update: DeviceUpdate | null }>("update.check", { platform: "windows" }, 30_000);
      offer = validOffer(r?.update, this.d.appVersion);
    } catch (e) {
      this.d.log.debug("update check failed", { err: errMsg(e) });
      return;
    }
    const before = this.offer?.version;
    this.offer = offer;
    if (offer?.version !== before) {
      this.state = "available";
      this.progress = undefined;
      this.detail = undefined;
    }
    const f = this.failure;
    if (f) {
      // Told once, now that the main PC answered (and the desktop app has surely connected).
      this.failure = null;
      if (offer?.version === f.version) {
        this.state = "error";
        this.detail = `Argus ${f.version} didn't install: ${f.why}.`;
      }
      this.d.notify?.(`Argus ${f.version} didn't install`, `${cap(f.why)}. Argus tries again in a few hours, or press Update on the Devices page.`);
    }
    this.d.onChange();
    if (offer && offer.version !== this.announced) {
      this.announced = offer.version;
      this.d.announce(offer.version);
    }
  }

  /** The installed app's exe, or null when this copy can't update itself. */
  private appExe(): string | null {
    if (!this.d.appRoot || !this.d.appPid) return null;
    const exe = path.join(this.d.appRoot, "Argus.exe");
    return this.d.handOver || fs.existsSync(exe) ? exe : null;
  }

  /**
   * Every minute while linked: install by itself when it's a good moment (nothing running, and either no input
   * for AUTO_IDLE_MS or an offer already waiting at the last start). True when an automatic install went ahead.
   */
  async tick(): Promise<boolean> {
    const offer = this.offer;
    if (!offer || this.busy || this.state === "downloading" || this.state === "installing" || !this.appExe()) return false;
    const now = this.now();
    const a = this.attempts();
    if (a && a.version === offer.version) {
      if (a.count >= AUTO_MAX) {
        if (this.gaveUp !== offer.version) {
          this.gaveUp = offer.version;
          this.d.log.warn("automatic update gave up", { version: offer.version, attempts: a.count, lastError: a.error });
        }
        return false;
      }
      if (now - a.lastAt < AUTO_RETRY_MS) return false;
    }
    if (this.d.busy?.()) return false;
    const atStart = this.pendingAtStart && now - this.startedAt < START_WINDOW_MS;
    const idle = this.d.idleMs?.() ?? null;
    if (!atStart && (idle === null || idle < AUTO_IDLE_MS)) return false;
    this.pendingAtStart = false;
    this.autoWhy = atStart ? "start" : "idle";
    this.d.log.info("updating automatically", {
      version: offer.version,
      why: atStart ? "waiting since the last start" : "idle",
      ...(idle !== null ? { idleMin: Math.round(idle / 60_000) } : {}),
    });
    this.d.notify?.(`Updating Argus to ${offer.version} from ${this.d.mainName()}…`, "Argus closes and opens again in a minute or so.");
    try {
      await this.install({ auto: true });
      return true;
    } catch {
      return false; // logged and recorded by install
    }
  }

  /** "update.install" (and tick): download, verify, then close Argus and install. */
  async install(opts: { auto?: boolean } = {}): Promise<void> {
    if (this.busy) throw new Error("The update is already on its way.");
    if (!this.d.appRoot || !this.d.appPid) throw new Error("This copy of Argus can't update itself. Install the update by hand.");
    const appExe = this.appExe();
    if (!appExe) throw new Error("Couldn't find the installed Argus app to restart after the update.");
    this.busy = true;
    let version: string | undefined;
    try {
      // A fresh offer: tickets expire, and the main PC may have been updated since.
      await this.refresh();
      const offer = this.offer;
      if (!offer) throw new Error(`${this.d.mainName()} has no newer Argus right now.`);
      version = offer.version;
      const before = this.d.meta?.get("updateAttempts") ?? null;
      this.noteAttempt(version);
      this.set("downloading", 0);
      const file = path.join(this.dir, `Argus-Setup-${offer.version}.exe`);
      const t0 = this.now();
      await this.download(offer, file);
      this.d.log.info("update downloaded", { version, bytes: offer.size, ms: this.now() - t0 });
      // The download can take minutes: an automatic install that is no longer a good moment (a call, a voice turn
      // or a reply started; the user came back) waits for the next one instead of closing Argus on them.
      if (opts.auto) {
        const idle = this.d.idleMs?.() ?? null;
        const back = this.autoWhy === "idle" && (idle === null || idle < AUTO_IDLE_MS);
        if (this.d.busy?.() || back) {
          this.d.log.info("automatic update postponed", { version, why: back ? "in use again" : "busy" });
          if (before) this.d.meta?.set("updateAttempts", before);
          else this.d.meta?.set("updateAttempts", "null");
          fs.rmSync(file, { force: true });
          this.set("available");
          throw new Postponed();
        }
      }
      this.set("installing");
      this.d.log.info("installing update from main PC", { version, auto: !!opts.auto });
      if (this.d.handOver) this.d.handOver(file);
      else await this.runInstaller(file, appExe, version);
    } catch (e) {
      if (e instanceof Postponed) throw e;
      this.d.log.warn("update failed", { version, auto: !!opts.auto, err: errMsg(e) });
      if (version) this.noteAttempt(version, errMsg(e));
      this.set("error", undefined, errMsg(e));
      throw e;
    } finally {
      this.busy = false;
    }
  }

  private attempts(): Attempts | null {
    try {
      const a = JSON.parse(this.d.meta?.get("updateAttempts") ?? "null") as Attempts | null;
      return a && typeof a.version === "string" && Number.isFinite(a.count) && Number.isFinite(a.lastAt) ? a : null;
    } catch {
      return null;
    }
  }

  /** A try of `version` starts (counted), or (with `error`) the latest one failed. */
  private noteAttempt(version: string, error?: string): void {
    if (!this.d.meta) return;
    const same = this.attempts();
    const a = same?.version === version ? same : null;
    const next: Attempts = error
      ? { version, count: a?.count ?? 1, lastAt: a?.lastAt ?? this.now(), error: error.slice(0, 300) }
      : { version, count: (a?.count ?? 0) + 1, lastAt: this.now() };
    this.d.meta.set("updateAttempts", JSON.stringify(next));
  }

  /**
   * At start: how the last update went. The update script leaves the installer's exit code in RESULT_FILE;
   * it's logged, and a failure is told (once the main PC answers) and counts against automatic retries.
   */
  checkLastInstall(): void {
    const file = path.join(this.dir, RESULT_FILE);
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return;
    }
    fs.rmSync(file, { force: true });
    let r: { version?: unknown; exitCode?: unknown; error?: unknown };
    try {
      r = JSON.parse(raw.replace(/^﻿/, ""));
    } catch {
      this.d.log.warn("unreadable update result", { raw: raw.slice(0, 200) });
      return;
    }
    const version = typeof r.version === "string" && /^\d+(\.\d+){1,3}$/.test(r.version) ? r.version : "?";
    const code = typeof r.exitCode === "number" && Number.isInteger(r.exitCode) ? r.exitCode : null;
    const error = typeof r.error === "string" && r.error.trim() ? r.error.trim().slice(0, 300) : undefined;
    if (version !== "?" && compareVersions(this.d.appVersion, version) >= 0) {
      if (code === 0) this.d.log.info("update installed", { version, exitCode: code });
      else this.d.log.warn("update installed, but the installer reported a problem", { version, exitCode: code, ...(error ? { error } : {}) });
      return;
    }
    const why =
      code === null
        ? error
          ? `the installer didn't start (${error})`
          : "the installer didn't report back"
        : code === 0
          ? `the installer finished, but this PC still runs ${this.d.appVersion}`
          : `the installer stopped with code ${code}`;
    this.d.log.warn("update didn't install", { version, exitCode: code, ...(error ? { error } : {}), running: this.d.appVersion });
    if (version !== "?") this.noteAttempt(version, why);
    this.failure = { version, why };
  }

  private set(state: SatelliteUpdate["state"], progress?: number, detail?: string): void {
    this.state = state;
    this.progress = progress;
    this.detail = detail;
    this.d.onChange();
  }

  private async download(offer: DeviceUpdate, file: string): Promise<void> {
    const t = this.d.target();
    const main = this.d.mainName();
    if (!t) throw new Error(`Can't reach ${main} right now.`);
    let sock;
    try {
      sock = await pinnedSocket(t.host, t.port, t.fp, 8000);
    } catch {
      throw new Error(`Couldn't download the update. Make sure ${main} is on and try again.`);
    }
    const tmp = file + ".part";
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      // Every failure ends the same way: the request stops, the file is closed, and the partial file goes.
      const fail = (msg: string) => {
        if (settled) return;
        settled = true;
        req.destroy();
        const rm = () => fs.rm(tmp, { force: true }, () => reject(new Error(msg)));
        if (out.closed) rm();
        else {
          out.once("close", rm);
          out.destroy();
        }
      };
      const out = this.d.openFile ? this.d.openFile(tmp) : fs.createWriteStream(tmp);
      // A full disk (ENOSPC) or any other write error must not go uncaught: that would shut Argus down.
      out.on("error", (e: NodeJS.ErrnoException) =>
        fail(
          e.code === "ENOSPC"
            ? `There isn't enough free disk space for the update (it needs about ${Math.ceil(offer.size / 1024 / 1024)} MB). Free some space and try again.`
            : `Couldn't save the update: ${e.message}`,
        ),
      );
      const hash = createHash("sha256");
      let got = 0;
      let lastEmit = 0;
      const req = http.request({ host: t.host, port: t.port, path: offer.path, method: "GET", createConnection: () => sock }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return fail(`Couldn't download the update (${main} answered ${res.statusCode}). Try again.`);
        }
        res.on("data", (c: Buffer) => {
          if (settled) return;
          got += c.length;
          if (got > offer.size) return fail(`The download didn't match what ${main} sent. Try again.`);
          hash.update(c);
          // The network can be faster than the disk: wait for the file to catch up.
          if (!out.write(c)) {
            res.pause();
            out.once("drain", () => res.resume());
          }
          const now = Date.now();
          if (now - lastEmit > 400) {
            lastEmit = now;
            this.set("downloading", Math.min(0.99, got / offer.size));
          }
        });
        res.on("end", () => {
          if (settled) return;
          out.end(() => {
            if (settled) return;
            if (got !== offer.size || hash.digest("hex") !== offer.sha256) return fail(`The download didn't match what ${main} sent. Try again.`);
            fs.rename(tmp, file, (e) => {
              if (e) return fail(`Couldn't save the update: ${e.message}`);
              settled = true;
              resolve();
            });
          });
        });
        res.on("error", () => fail(`The download from ${main} stopped. Try again.`));
      });
      req.setTimeout(60_000, () => fail(`The download from ${main} stalled. Try again.`));
      req.on("error", () => fail(`Couldn't download the update. Make sure ${main} is on and try again.`));
      req.end();
    });
    this.set("downloading", 1);
  }

  /**
   * Hand over to a PowerShell script (updateScript) that waits for this core to stop its own work, closes the
   * app, installs silently, and starts Argus again. It must outlive this app: the desktop app keeps the core
   * and its children in a kill-on-close job, so the script is started with CREATE_BREAKAWAY_FROM_JOB (and a
   * hidden console; a console-less PowerShell can die before running anything, which is how 1.3.3 → 1.4.0
   * stalled on "installing"). Throws, with the installer's path, if the script doesn't start.
   */
  private async runInstaller(installer: string, appExe: string, version: string): Promise<void> {
    const dir = this.dir;
    const script = path.join(dir, "jarvis-update.ps1");
    const marker = path.join(dir, "jarvis-update.started");
    const coreDone = path.join(dir, "jarvis-update.core-stopped");
    const result = path.join(dir, RESULT_FILE);
    for (const f of [marker, coreDone, result]) fs.rmSync(f, { force: true });
    fs.writeFileSync(script, updateScript());
    const q = (v: string) => `"${v}"`;
    const args = [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", q(script),
      "-Installer", q(installer), "-AppPid", String(this.d.appPid), "-CorePid", String(process.pid), "-AppExe", q(appExe), "-Marker", q(marker),
      "-Version", version, "-Result", q(result), "-CoreDone", q(coreDone),
    ].join(" ");
    const byHand = `Couldn't start the installer. Close Argus and run ${installer} yourself.`;
    try {
      if (this.d.launch) await this.d.launch(args);
      else
        await psw.run(
          `$__ps = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
$__r = [JarvisNative.Launch]::Detached($__ps, ('"' + $__ps + '" ' + ${psq(args)}))
if ($__r -ne 0) { throw "CreateProcess failed ($__r)" }`,
          { timeoutMs: 30_000, needs: ["native"] },
        );
    } catch (e) {
      this.d.log.warn("couldn't start the update script", { err: errMsg(e) });
      throw new Error(byHand);
    }
    // The script writes the marker first thing; if it never does, say so instead of sitting on "installing".
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(marker)) {
        // Then this core stops its own work (after the update RPC's answer has gone out) and says so in coreDone;
        // the script closes the app only after that, and force-stops this process if it's still there 5 s later.
        setTimeout(() => void this.stopCore(coreDone), 300).unref?.();
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    this.d.log.warn("update script didn't start", { script });
    throw new Error(byHand);
  }

  private async stopCore(doneFile: string): Promise<void> {
    if (this.d.shutdown) {
      this.d.log.info("stopping this core for the update");
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([this.d.shutdown(), new Promise<void>((r) => (timer = setTimeout(r, 8000)))]);
      } catch (e) {
        this.d.log.warn("shutdown before the update failed", { err: errMsg(e) });
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      fs.writeFileSync(doneFile, String(process.pid));
    } catch {}
  }
}

/** An automatic install stopped after its download because it's no longer a good moment (not a failure). */
class Postponed extends Error {
  constructor() {
    super("The update waits for a better moment.");
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The detached update script. It waits (up to 10 s) for this core to finish its own shutdown, closes the app,
 * gives the core 5 more seconds before force-stopping it, runs the installer silently, writes the installer's
 * exit code to $Result for the next start to read, and starts Argus again (also after a failed install).
 */
export function updateScript(): string {
  return [
    "param([string]$Installer, [int]$AppPid, [int]$CorePid, [string]$AppExe, [string]$Marker, [string]$Version, [string]$Result, [string]$CoreDone)",
    "Set-Content -LiteralPath $Marker -Value $PID",
    "for ($i = 0; $i -lt 40 -and -not (Test-Path -LiteralPath $CoreDone) -and (Get-Process -Id $CorePid -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }",
    "Stop-Process -Id $AppPid -Force -ErrorAction SilentlyContinue",
    "for ($i = 0; $i -lt 20 -and (Get-Process -Id $CorePid -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }",
    "Stop-Process -Id $CorePid -Force -ErrorAction SilentlyContinue",
    "Start-Sleep -Milliseconds 500",
    "$code = $null; $err = ''",
    "try { $p = Start-Process -FilePath $Installer -ArgumentList '/S' -PassThru -ErrorAction Stop; $null = $p.Handle; $p.WaitForExit(); $code = $p.ExitCode } catch { $err = $_.Exception.Message }",
    "try { [IO.File]::WriteAllText($Result, (@{ version = $Version; exitCode = $code; error = $err } | ConvertTo-Json -Compress)) } catch {}",
    "Start-Process -FilePath $AppExe",
    "Remove-Item -LiteralPath $Installer, $Marker, $CoreDone -Force -ErrorAction SilentlyContinue",
    "",
  ].join("\r\n");
}

/** Only accept a well-formed offer that is actually newer than this PC. */
export function validOffer(u: unknown, current: string): DeviceUpdate | null {
  if (!u || typeof u !== "object") return null;
  const o = u as Record<string, unknown>;
  if (o.platform !== "windows") return null;
  if (typeof o.version !== "string" || !/^\d+(\.\d+){1,3}$/.test(o.version) || compareVersions(o.version, current) <= 0) return null;
  if (!Number.isInteger(o.size) || (o.size as number) < 1024 || (o.size as number) > MAX_INSTALLER) return null;
  if (typeof o.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(o.sha256)) return null;
  if (typeof o.path !== "string" || !/^\/update\/[0-9a-f]{48}$/.test(o.path)) return null;
  return { platform: "windows", version: o.version, size: o.size as number, sha256: o.sha256, path: o.path, from: typeof o.from === "string" ? o.from.slice(0, 80) : "" };
}
