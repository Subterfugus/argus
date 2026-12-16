/**
 * Satellite link config in the data dir:
 *   satellite.json   { v, mainName, hosts, port, fp, deviceId, deviceName, pairedAt, lastHost? }
 *   satellite-token  the long-lived device token from the main PC (written like local-token: mode 0600)
 * Presence of both = this PC is in "Connect to my main PC" mode.
 */
import fs from "node:fs";
import path from "node:path";
import { validHost } from "./code.ts";

export interface SatelliteConfig {
  v: 1;
  mainName: string;
  hosts: string[];
  port: number;
  /** Main PC's TLS cert SHA-256 (hex lowercase), pinned. */
  fp: string;
  /** Our device id on the main PC (stable across re-pairing). */
  deviceId: string;
  deviceName: string;
  pairedAt: number;
  lastHost?: string;
}

const CFG = "satellite.json";
const TOKEN = "satellite-token";

export function loadSatellite(dataDir: string): { config: SatelliteConfig; token: string } | null {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dataDir, CFG), "utf8")) as SatelliteConfig;
    const token = fs.readFileSync(path.join(dataDir, TOKEN), "utf8").trim();
    if (c?.v !== 1 || !Array.isArray(c.hosts) || !/^[0-9a-f]{64}$/.test(String(c.fp)) || !Number.isInteger(c.port) || !token || token.length > 200) return null;
    const hosts = c.hosts.filter(validHost).slice(0, 8);
    if (!hosts.length || typeof c.deviceId !== "string" || !c.deviceId) return null;
    return {
      config: {
        v: 1,
        mainName: String(c.mainName ?? "Main PC").slice(0, 80),
        hosts,
        port: c.port,
        fp: c.fp,
        deviceId: c.deviceId.slice(0, 100),
        deviceName: String(c.deviceName ?? "").slice(0, 80),
        pairedAt: Number(c.pairedAt) || 0,
        ...(validHost(c.lastHost) ? { lastHost: c.lastHost } : {}),
      },
      token,
    };
  } catch {
    return null;
  }
}

export function saveSatellite(dataDir: string, config: SatelliteConfig, token?: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  if (token !== undefined) {
    const tf = path.join(dataDir, TOKEN);
    try {
      fs.rmSync(tf, { force: true }); // mode only applies when the file is created
    } catch {}
    fs.writeFileSync(tf, token, { encoding: "utf8", mode: 0o600 });
  }
  const tmp = path.join(dataDir, `${CFG}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), "utf8");
  fs.renameSync(tmp, path.join(dataDir, CFG));
}

export function clearSatellite(dataDir: string): void {
  for (const f of [TOKEN, CFG]) {
    try {
      fs.rmSync(path.join(dataDir, f), { force: true });
    } catch {}
  }
}
