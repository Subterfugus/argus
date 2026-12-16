/**
 * Main PC → paired devices: app updates without GitHub.
 *
 * The installed app carries its own Windows installer (the NSIS post-install hook copies it to
 * <app>\updates\Argus-Setup.exe) and the matching Android APK (bundled at <app>\resources\android\Argus.apk
 * with apk.json). A paired device asks "update.check"; when the file is newer than the device's appVersion
 * it gets the version, size, SHA-256 and a one-time download path on the remote (pinned TLS) listener.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import type { DeviceUpdate } from "@jarvis/protocol";
import type { Logger } from "./util/log.ts";

export type UpdatePlatform = DeviceUpdate["platform"];

/** "1.3.10" > "1.3.9". Suffixes like "-debug" are ignored. Missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    String(v ?? "")
      .trim()
      .replace(/^v/i, "")
      .split(/[-+\s]/)[0]!
      .split(".")
      .map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** The installed app's folder (…\Argus) when running from the bundled core (resources\core\core.mjs). */
export function appRootFromEntry(entry: string | undefined): string | null {
  if (!entry) return null;
  const dir = path.dirname(path.resolve(entry));
  if (path.basename(dir).toLowerCase() !== "core") return null;
  const res = path.dirname(dir);
  if (path.basename(res).toLowerCase() !== "resources") return null;
  return path.dirname(res);
}

interface FileInfo {
  file: string;
  version: string;
  versionCode?: number;
  size: number;
  sha256: string;
  mtimeMs: number;
}

const TICKET_MS = 30 * 60_000;
const MAX_TICKETS = 64;

export class UpdateOffers {
  private cache = new Map<UpdatePlatform, FileInfo>();
  private tickets = new Map<string, { file: string; size: number; expires: number }>();
  /** What each platform's file is (no hashing), for the Devices page: refreshed at most once a minute. */
  private latest = new Map<UpdatePlatform, { version: string | null; at: number }>();

  constructor(
    private log: Logger,
    /** The installed app folder, or null (running from source: nothing to offer). */
    readonly appRoot: string | null,
    /** This PC's own version: the installer it carries is the one it was installed from. */
    private version: string,
    private pcName: () => string,
  ) {}

  /** Where each platform's file lives (exposed for tests and the Devices page). */
  paths(): { windows: string; android: string; androidInfo: string } | null {
    if (!this.appRoot) return null;
    return {
      windows: path.join(this.appRoot, "updates", "Argus-Setup.exe"),
      android: path.join(this.appRoot, "resources", "android", "Argus.apk"),
      androidInfo: path.join(this.appRoot, "resources", "android", "apk.json"),
    };
  }

  /** The file this PC can hand out for a platform (hashed once per file change), or null. */
  async available(platform: UpdatePlatform): Promise<FileInfo | null> {
    const p = this.paths();
    if (!p) return null;
    const file = platform === "windows" ? p.windows : p.android;
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size < 1024) return null;
    let version = this.version;
    let versionCode: number | undefined;
    if (platform === "android") {
      try {
        const info = JSON.parse(await fs.promises.readFile(p.androidInfo, "utf8")) as { versionName?: unknown; versionCode?: unknown };
        if (typeof info.versionName !== "string" || !/^\d+(\.\d+){1,3}$/.test(info.versionName)) return null;
        version = info.versionName;
        if (Number.isInteger(info.versionCode)) versionCode = info.versionCode as number;
      } catch {
        return null;
      }
    }
    const hit = this.cache.get(platform);
    if (hit && hit.file === file && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.version === version) return hit;
    const sha256 = await sha256File(file);
    const info: FileInfo = { file, version, ...(versionCode !== undefined ? { versionCode } : {}), size: st.size, sha256, mtimeMs: st.mtimeMs };
    this.cache.set(platform, info);
    return info;
  }

  /** The version this PC can hand out for a platform (null: none), without hashing the file. Cached for a minute. */
  async latestVersion(platform: UpdatePlatform): Promise<string | null> {
    const hit = this.latest.get(platform);
    if (hit && Date.now() - hit.at < 60_000) return hit.version;
    let version: string | null = null;
    const p = this.paths();
    if (p) {
      try {
        const st = await fs.promises.stat(platform === "windows" ? p.windows : p.android);
        if (st.isFile() && st.size >= 1024) {
          if (platform === "windows") version = this.version;
          else {
            const info = JSON.parse(await fs.promises.readFile(p.androidInfo, "utf8")) as { versionName?: unknown };
            if (typeof info.versionName === "string" && /^\d+(\.\d+){1,3}$/.test(info.versionName)) version = info.versionName;
          }
        }
      } catch {}
    }
    this.latest.set(platform, { version, at: Date.now() });
    return version;
  }

  /**
   * For the Devices page: the newer version waiting for a device of this kind, or undefined. Answers from the
   * cache (latestVersion fills it), so it can run on every devices.updated.
   */
  waitingFor(kind: string, appVersion: string): string | undefined {
    const platform: UpdatePlatform | null = kind === "pc" ? "windows" : kind === "android" ? "android" : null;
    if (!platform) return undefined;
    const hit = this.latest.get(platform);
    if (!hit || Date.now() - hit.at >= 60_000) void this.latestVersion(platform);
    const v = hit?.version;
    return v && compareVersions(v, appVersion) > 0 ? v : undefined;
  }

  /** "update.check": an offer when the file is newer than what the device runs. */
  async check(platform: UpdatePlatform, deviceVersion: string): Promise<DeviceUpdate | null> {
    const f = await this.available(platform);
    if (!f || compareVersions(f.version, deviceVersion) <= 0) return null;
    const ticket = this.issue(f.file, f.size);
    this.log.info("update offered", { platform, version: f.version, deviceVersion });
    return {
      platform,
      version: f.version,
      ...(f.versionCode !== undefined ? { versionCode: f.versionCode } : {}),
      size: f.size,
      sha256: f.sha256,
      path: `/update/${ticket}`,
      from: this.pcName(),
    };
  }

  private issue(file: string, size: number): string {
    const now = Date.now();
    for (const [k, t] of this.tickets) if (t.expires < now) this.tickets.delete(k);
    while (this.tickets.size >= MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value!);
    const ticket = randomBytes(24).toString("hex");
    this.tickets.set(ticket, { file, size, expires: now + TICKET_MS });
    return ticket;
  }

  /**
   * GET /update/<ticket> on the remote listener. The ticket (48 hex chars, from an authenticated
   * update.check) is the only credential; it stays valid for 30 minutes so a dropped download can retry.
   */
  serve(pathname: string, req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const m = /^\/update\/([0-9a-f]{48})$/.exec(pathname);
    if (!m) return false;
    const t = this.tickets.get(m[1]!);
    if (req.method !== "GET" || !t || t.expires < Date.now()) {
      res.writeHead(t ? 405 : 404).end();
      return true;
    }
    // Each download is logged: who, how much, and whether it finished (a laptop stuck on an old version shows here).
    const info = { ticket: m[1]!.slice(0, 8), file: path.basename(t.file), size: t.size, from: req.socket.remoteAddress ?? "?" };
    const t0 = Date.now();
    let done = false;
    const stream = fs.createReadStream(t.file);
    stream.once("open", () => {
      this.log.info("update download started", info);
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(t.size), "Cache-Control": "no-store" });
      stream.pipe(res);
    });
    stream.once("error", (e) => {
      this.log.warn("update download failed", { ...info, err: String(e) });
      if (!res.headersSent) res.writeHead(404).end();
      else res.destroy();
    });
    res.once("finish", () => {
      done = true;
      this.log.info("update download done", { ...info, bytes: stream.bytesRead, ms: Date.now() - t0 });
    });
    res.once("close", () => {
      stream.destroy();
      if (!done && res.headersSent) this.log.warn("update download aborted", { ...info, bytesRead: stream.bytesRead, ms: Date.now() - t0 });
    });
    return true;
  }
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    fs.createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}
