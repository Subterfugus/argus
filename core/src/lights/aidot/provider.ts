/**
 * AiDot lights provider for the Argus core.
 *
 * Signs in to the AiDot cloud once (email + password + country), caches the device list with each
 * bulb's local key/password, then controls bulbs over the LAN (local.ts). Only what's needed to
 * reconnect is persisted (tokens, user id, device list, per-bulb keys) — never the account password.
 * If the cloud session expires, bulbs keep working from the cached keys; the "sign in again" error
 * appears only when something actually needs the cloud (refresh).
 *
 * Protocol details are ported from python-aidot (MIT, Copyright (c) 2024 Aidot Development Team).
 */
import crypto from "node:crypto";
import net from "node:net";
import type { LightDevice, LightsStatus, RpcMethods } from "@jarvis/protocol";
import { AidotCloud, AidotCloudError, resolveCountry, type CloudDevice, type CloudSession } from "./cloud.ts";
import { AidotBulb, AidotDiscovery, applyAttr, hexToRgbw, type BulbOptions, type BulbState, type DeviceAttr, type DiscoveryOptions } from "./local.ts";

export type LightsSetParams = RpcMethods["lights.set"]["params"];

/** Local copy of the shared provider shape (the parent's lights/index.ts owns the real one). */
export interface LightsProvider {
  status(): Promise<LightsStatus>;
  signIn(email: string, password: string, country: string): Promise<LightsStatus>;
  signOut(): Promise<LightsStatus>;
  refresh(): Promise<LightsStatus>;
  set(p: LightsSetParams): Promise<LightsStatus>;
  onChange?: (s: LightsStatus) => void;
}

export interface AidotPersistence {
  load(): Promise<string | null>;
  save(json: string | null): Promise<void>;
}

export interface AidotLightsOptions {
  /** API base per region. Tests point this at a fake server; default is the real AiDot cloud. */
  cloudBaseUrl?: (region: string) => string;
  fetch?: typeof fetch;
  /** Bulb TCP port (default 10000), or a per-device lookup (tests run several fake bulbs on 127.0.0.1). */
  bulbPort?: number | ((deviceId: string) => number);
  /** Overrides the bulbs' last-known IPs (tests only). */
  bulbHost?: (deviceId: string) => string | undefined;
  /** false = never run UDP discovery. Otherwise overrides for the broadcast address/port/cadence. */
  discovery?: false | Partial<Omit<DiscoveryOptions, "userId" | "onFound" | "log">>;
  /** Connection timings (heartbeat, reconnect backoff…). */
  bulb?: Omit<BulbOptions, "port" | "onChange" | "log">;
  /** How long `set` waits for a bulb that's still connecting before calling it offline. */
  offlineGraceMs?: number;
  log?: { info(msg: string, data?: Record<string, unknown>): void; warn(msg: string, data?: Record<string, unknown>): void };
}

export const SIGN_IN_AGAIN = "Sign in to AiDot again to refresh your lights.";

interface CachedDevice {
  id: string;
  name: string;
  room?: string;
  modelId?: string;
  aesKey: string;
  /** The bulb's own local password from the cloud (not the account password). */
  localPassword: string;
  simpleVersion?: string;
  ip?: string;
  supportsColor?: boolean;
  supportsCct?: boolean;
  colorTempRange?: [number, number];
  /** Last state the cloud reported (shown until the bulb reports itself). */
  state: BulbState;
  /** When the bulb stopped answering (epoch ms); kept across restarts. */
  unreachableSince?: number;
}

interface Persisted {
  v: 1;
  /** Masked email, for display only. */
  account: string;
  country: string;
  region: string;
  terminalId: string;
  userId: string;
  /** null once the cloud session has expired (local control keeps working). */
  session: { accessToken: string; refreshToken: string } | null;
  devices: CachedDevice[];
}

export function maskEmail(email: string): string {
  const e = email.trim();
  const at = e.lastIndexOf("@");
  if (at <= 0) return e.length <= 2 ? "***" : `${e.slice(0, 2)}***`;
  const local = e.slice(0, at);
  const keep = local.length <= 2 ? 1 : 2;
  return `${local.slice(0, keep)}***${e.slice(at)}`;
}

const norm = (s: string | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

function toCached(d: CloudDevice & { houseName?: string }, prev?: CachedDevice): CachedDevice {
  let supportsColor: boolean | undefined;
  let supportsCct: boolean | undefined;
  let colorTempRange: [number, number] | undefined;
  const modules = d.product?.serviceModules;
  if (Array.isArray(modules)) {
    supportsColor = false;
    supportsCct = false;
    for (const m of modules) {
      if (m?.identity === "control.light.rgbw") {
        supportsColor = true;
        supportsCct = true;
      } else if (m?.identity === "control.light.cct") {
        supportsCct = true;
        const p = m.properties?.[0];
        const lo = Number(p?.minValue);
        const hi = Number(p?.maxValue);
        if (Number.isFinite(lo) && Number.isFinite(hi) && lo > 0 && hi >= lo) colorTempRange = [lo, hi];
      }
    }
  }
  const props = (d.properties && typeof d.properties === "object" ? d.properties : {}) as Record<string, unknown>;
  const cloudIp = typeof props.ipAddress === "string" && net.isIP(props.ipAddress) ? props.ipAddress : undefined;
  const roomObj = d.room as { name?: unknown } | undefined;
  const room =
    (typeof d.roomName === "string" && d.roomName.trim()) ||
    (roomObj && typeof roomObj.name === "string" && roomObj.name.trim()) ||
    (typeof d.houseName === "string" && d.houseName.trim()) ||
    undefined;
  return {
    id: String(d.id),
    name: (typeof d.name === "string" && d.name.trim()) || "Light",
    room,
    modelId: typeof d.modelId === "string" ? d.modelId : undefined,
    aesKey: String(d.aesKey?.[0] ?? ""),
    localPassword: typeof d.password === "string" ? d.password : "",
    simpleVersion: d.simpleVersion != null ? String(d.simpleVersion) : undefined,
    // python-aidot ignores the cloud IP for first-generation bulbs; keep a discovered one if we had it.
    ip: d.modelId === "lk.WIFI-RGBWLight-D0006" ? prev?.ip : (cloudIp ?? prev?.ip),
    supportsColor,
    supportsCct,
    colorTempRange,
    state: applyAttr({}, props),
    ...(prev?.unreachableSince !== undefined ? { unreachableSince: prev.unreachableSince } : {}),
  };
}

export class AidotLights implements LightsProvider {
  onChange?: (s: LightsStatus) => void;
  private data: Persisted | null = null;
  private cloud: AidotCloud | null = null;
  private bulbs = new Map<string, AidotBulb>();
  private discovery: AidotDiscovery | null = null;
  private error: string | undefined;
  private closed = false;
  private waiters = new Set<() => void>();
  private readonly ready: Promise<void>;

  constructor(
    private readonly persistence: AidotPersistence,
    private readonly opts: AidotLightsOptions = {},
  ) {
    this.ready = this.init();
  }

  // ───────────── lifecycle ─────────────

  private async init(): Promise<void> {
    let raw: string | null = null;
    try {
      raw = await this.persistence.load();
    } catch (e) {
      this.opts.log?.warn("aidot: couldn't load saved state", { error: (e as Error).message });
    }
    if (!raw || this.closed) return;
    try {
      const p = JSON.parse(raw) as Persisted;
      if (p?.v !== 1 || !Array.isArray(p.devices) || typeof p.userId !== "string") throw new Error("unrecognised");
      this.data = p;
      this.cloud = this.makeCloud(p);
      this.syncBulbs();
    } catch (e) {
      this.opts.log?.warn("aidot: ignoring unreadable saved state", { error: (e as Error).message });
    }
  }

  /** End every socket and timer. The provider is unusable afterwards. */
  async close(): Promise<void> {
    this.closed = true;
    await this.ready.catch(() => {});
    this.discovery?.close();
    this.discovery = null;
    for (const b of this.bulbs.values()) b.close();
    this.bulbs.clear();
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  private makeCloud(p: Persisted): AidotCloud {
    return new AidotCloud({
      region: p.region,
      baseUrl: this.opts.cloudBaseUrl,
      fetch: this.opts.fetch,
      session: p.session ? { userId: p.userId, ...p.session } : undefined,
      onTokens: (s) => {
        if (this.data && this.data.userId === s.userId) {
          this.data.session = { accessToken: s.accessToken, refreshToken: s.refreshToken };
          void this.persist();
        }
      },
    });
  }

  private async persist(): Promise<void> {
    try {
      await this.persistence.save(this.data ? JSON.stringify(this.data) : null);
    } catch (e) {
      this.opts.log?.warn("aidot: couldn't save state", { error: (e as Error).message });
    }
  }

  private emit(): void {
    for (const w of this.waiters) w();
    if (!this.onChange || this.closed) return;
    try {
      this.onChange(this.snapshot());
    } catch (e) {
      this.opts.log?.warn("aidot: onChange listener threw", { error: (e as Error).message });
    }
  }

  /** Make the live bulb connections match the cached device list; start/stop discovery to match. */
  private syncBulbs(): void {
    if (this.closed) return;
    const devices = this.data?.devices ?? [];
    const userId = this.data?.userId ?? "";
    const wanted = new Map(devices.map((d) => [d.id, d]));
    for (const [id, b] of this.bulbs) {
      const d = wanted.get(id);
      if (!d || b.cfg.aesKey !== d.aesKey || b.cfg.password !== d.localPassword || b.cfg.userId !== userId || b.cfg.simpleVersion !== d.simpleVersion) {
        b.close();
        this.bulbs.delete(id);
      }
    }
    for (const d of devices) {
      let b = this.bulbs.get(d.id);
      if (!b) {
        const port = typeof this.opts.bulbPort === "function" ? this.opts.bulbPort(d.id) : this.opts.bulbPort;
        b = new AidotBulb(
          { id: d.id, aesKey: d.aesKey, password: d.localPassword, userId, modelId: d.modelId, simpleVersion: d.simpleVersion },
          { ...this.opts.bulb, port, onChange: (bulb) => this.onBulbChange(bulb), log: (m, x) => this.opts.log?.info(m, x) },
        );
        b.state = { ...d.state };
        b.unreachableSince = d.unreachableSince;
        this.bulbs.set(d.id, b);
      }
      const host = this.opts.bulbHost?.(d.id) ?? d.ip;
      if (host) b.setHost(host);
    }
    // Discovery only while signed in with at least one cached light.
    const wantDiscovery = this.opts.discovery !== false && !!this.data && devices.length > 0;
    if (wantDiscovery && !this.discovery) {
      this.discovery = new AidotDiscovery({
        ...(this.opts.discovery || {}),
        userId,
        onFound: (devId, ip) => this.onDiscovered(devId, ip),
        log: (m, x) => this.opts.log?.info(m, x),
      });
      this.discovery.start();
    } else if (!wantDiscovery && this.discovery) {
      this.discovery.close();
      this.discovery = null;
    }
  }

  /** A bulb connected, dropped, or started/stopped answering: keep "not answering since" for the next start. */
  private onBulbChange(b: AidotBulb): void {
    const d = this.data?.devices.find((x) => x.id === b.id);
    if (d && d.unreachableSince !== b.unreachableSince) {
      if (b.unreachableSince === undefined) delete d.unreachableSince;
      else d.unreachableSince = b.unreachableSince;
      void this.persist();
    }
    this.emit();
  }

  private onDiscovered(devId: string, ip: string): void {
    const d = this.data?.devices.find((x) => x.id === devId);
    const b = this.bulbs.get(devId);
    if (!d || !b) return;
    if (!this.opts.bulbHost) b.setHost(ip);
    else b.poke(true);
    if (d.ip !== ip) {
      d.ip = ip;
      void this.persist();
    }
  }

  // ───────────── status ─────────────

  private snapshot(): LightsStatus {
    const devices: LightDevice[] = (this.data?.devices ?? []).map((d) => {
      const b = this.bulbs.get(d.id);
      const s = b?.state ?? d.state;
      const out: LightDevice = { id: d.id, name: d.name, online: !!b?.online };
      const since = b ? b.unreachableSince : d.unreachableSince;
      if (!out.online && since !== undefined) out.unreachableSince = since;
      if (d.room) out.room = d.room;
      if (s.on !== undefined) out.on = s.on;
      if (s.brightness !== undefined) out.brightness = s.brightness;
      if (s.colorTemp !== undefined && d.supportsCct !== false) out.colorTemp = s.colorTemp;
      if (d.colorTempRange) out.colorTempRange = d.colorTempRange;
      if (s.color !== undefined && d.supportsColor !== false) out.color = s.color;
      if (d.supportsColor !== undefined) out.supportsColor = d.supportsColor;
      return out;
    });
    const st: LightsStatus = { provider: "aidot", signedIn: !!this.data, devices };
    if (this.data) st.account = this.data.account;
    if (this.error) st.error = this.error;
    return st;
  }

  async status(): Promise<LightsStatus> {
    await this.ready;
    return this.snapshot();
  }

  // ───────────── account ─────────────

  async signIn(email: string, password: string, country: string): Promise<LightsStatus> {
    await this.ready;
    this.assertOpen();
    email = (email ?? "").trim();
    if (!email || !password) throw new Error("Enter your AiDot email and password.");
    const c = resolveCountry(country);
    if (!c) throw new Error(`I don't recognise the country "${country}". Use the one your AiDot account is registered in.`);
    const terminalId = this.data?.terminalId ?? crypto.createHash("md5").update(crypto.randomUUID()).digest("hex");
    const pending: Persisted = { v: 1, account: maskEmail(email), country: c.name, region: c.region, terminalId, userId: "", session: null, devices: [] };
    const cloud = this.makeCloud(pending);
    let session: CloudSession;
    let raw: (CloudDevice & { houseName?: string })[];
    try {
      session = await cloud.login(email, password, c.name, terminalId);
      pending.userId = session.userId;
      pending.session = { accessToken: session.accessToken, refreshToken: session.refreshToken };
      raw = await cloud.allDevices();
    } catch (e) {
      throw new Error(e instanceof AidotCloudError ? e.message : `AiDot sign-in failed: ${(e as Error).message}`);
    }
    this.assertOpen();
    const prev = this.data?.userId === session.userId ? this.data.devices : [];
    pending.devices = this.lightsFrom(raw, prev);
    pending.session = cloud.session ? { accessToken: cloud.session.accessToken, refreshToken: cloud.session.refreshToken } : pending.session;
    this.data = pending;
    this.cloud = this.makeCloud(pending);
    this.error = undefined;
    await this.persist();
    this.syncBulbs();
    this.discovery?.burst();
    this.emit();
    return this.snapshot();
  }

  async signOut(): Promise<LightsStatus> {
    await this.ready;
    this.data = null;
    this.cloud = null;
    this.error = undefined;
    this.syncBulbs();
    for (const b of this.bulbs.values()) b.close();
    this.bulbs.clear();
    await this.persistence.save(null).catch((e: Error) => this.opts.log?.warn("aidot: couldn't clear state", { error: e.message }));
    this.emit();
    return this.snapshot();
  }

  async refresh(): Promise<LightsStatus> {
    await this.ready;
    this.assertOpen();
    const data = this.data;
    if (!data || !this.cloud) throw new Error("Sign in to AiDot first.");
    this.discovery?.burst();
    for (const b of this.bulbs.values()) b.poke();
    if (!data.session) {
      this.error = SIGN_IN_AGAIN;
      this.emit();
      return this.snapshot();
    }
    try {
      const raw = await this.cloud.allDevices();
      if (this.data !== data || this.closed) return this.snapshot();
      data.devices = this.lightsFrom(raw, data.devices);
      this.error = undefined;
      await this.persist();
      this.syncBulbs();
    } catch (e) {
      if (e instanceof AidotCloudError && (e.kind === "auth" || e.kind === "credentials")) {
        data.session = null;
        this.error = SIGN_IN_AGAIN;
        await this.persist();
      } else {
        this.error = e instanceof AidotCloudError ? e.message : `Couldn't refresh AiDot lights: ${(e as Error).message}`;
      }
    }
    this.emit();
    return this.snapshot();
  }

  private lightsFrom(raw: (CloudDevice & { houseName?: string })[], prev: CachedDevice[]): CachedDevice[] {
    return raw
      .filter((d) => d && d.id && d.type === "light" && Array.isArray(d.aesKey) && typeof d.aesKey[0] === "string" && d.aesKey[0])
      .map((d) => toCached(d, prev.find((p) => p.id === String(d.id))));
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Lights are shutting down.");
  }

  // ───────────── control ─────────────

  private async waitOnline(b: AidotBulb, ms: number): Promise<boolean> {
    if (b.online) return true;
    b.poke(true); // a command for this light: try it now, and start the backoff over
    if (!b.host || ms <= 0) return b.online;
    const deadline = Date.now() + ms;
    while (!b.online && !this.closed && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.max(1, deadline - Date.now()));
        t.unref();
        const self = this;
        function done() {
          clearTimeout(t);
          self.waiters.delete(done);
          resolve();
        }
        this.waiters.add(done);
      });
    }
    return b.online;
  }

  async set(p: LightsSetParams): Promise<LightsStatus> {
    await this.ready;
    this.assertOpen();
    const data = this.data;
    if (!data) throw new Error("Sign in to AiDot first.");
    if (!data.devices.length) throw new Error("There are no lights on this AiDot account.");
    p = p ?? {};
    if (p.on === undefined && p.brightness === undefined && p.colorTemp === undefined && p.color === undefined) {
      throw new Error("Say what to change: on, off, brightness, colour temperature or colour.");
    }

    // What to send (before per-light capability checks).
    const base: DeviceAttr = {};
    if (p.on !== undefined) base.OnOff = p.on ? 1 : 0;
    if (p.brightness !== undefined) {
      const n = Number(p.brightness);
      if (!Number.isFinite(n)) throw new Error("Brightness must be a number from 0 to 100.");
      const v = Math.round(Math.max(0, Math.min(100, n)));
      if (v === 0 && p.on === undefined) base.OnOff = 0;
      else base.Dimming = Math.max(1, v);
    }
    let kelvin: number | undefined;
    if (p.colorTemp !== undefined) {
      kelvin = Number(p.colorTemp);
      if (!Number.isFinite(kelvin) || kelvin <= 0) throw new Error("Colour temperature must be in kelvin, like 2700.");
    }
    let rgbw: number | undefined;
    if (p.color !== undefined) {
      try {
        rgbw = hexToRgbw(String(p.color));
      } catch {
        throw new Error(`"${p.color}" isn't a colour I understand. Use #rrggbb.`);
      }
    }

    // Who to send it to.
    let targets: CachedDevice[];
    const byRoom = p.room !== undefined && norm(p.room) !== "";
    if (byRoom) {
      targets = data.devices.filter((d) => norm(d.room) === norm(p.room));
      if (!targets.length) throw new Error(`No room called "${p.room}".`);
    } else if (p.id !== undefined && norm(p.id) !== "") {
      const hit = data.devices.find((d) => d.id === p.id) ?? data.devices.filter((d) => norm(d.name) === norm(p.id));
      const list = Array.isArray(hit) ? hit : [hit];
      if (!list.length) throw new Error(`No light called "${p.id}".`);
      targets = list;
    } else if (data.devices.length === 1) {
      targets = data.devices;
    } else {
      throw new Error("Which light? Say a light's name or a room.");
    }
    const single = !byRoom && targets.length === 1;

    const plans: { d: CachedDevice; b: AidotBulb; attr: DeviceAttr }[] = [];
    for (const d of targets) {
      const b = this.bulbs.get(d.id);
      if (!b) continue;
      const attr: DeviceAttr = { ...base };
      if (rgbw !== undefined) {
        if (d.supportsColor === false) {
          if (single) throw new Error(`${d.name} can't change colour.`);
        } else attr.RGBW = rgbw;
      }
      if (kelvin !== undefined) {
        if (d.supportsCct === false) {
          if (single) throw new Error(`${d.name} doesn't do white temperature.`);
        } else {
          const [lo, hi] = d.colorTempRange ?? [1000, 10000];
          attr.CCT = Math.round(Math.max(lo, Math.min(hi, kelvin)));
        }
      }
      if (Object.keys(attr).length) plans.push({ d, b, attr });
    }
    if (!plans.length) throw new Error(byRoom ? `None of the lights in ${targets[0].room} can do that.` : "That light can't do that.");

    const grace = this.opts.offlineGraceMs ?? 3_000;
    const online = await Promise.all(plans.map((x) => this.waitOnline(x.b, grace)));
    this.assertOpen();
    // Each light answers (or doesn't) on its own; one that doesn't is rolled back and redialled (AidotBulb.set).
    const results = await Promise.all(
      plans.map((x, i) =>
        online[i]
          ? x.b.set(x.attr).then(
              () => "ok" as const,
              (e: unknown) => (e instanceof Error && /didn't answer/.test(e.message) ? ("silent" as const) : ("offline" as const)),
            )
          : ("offline" as const),
      ),
    );
    this.assertOpen();
    if (!results.includes("ok")) {
      this.emit();
      const silent = results.includes("silent");
      if (!byRoom && plans.length === 1) throw new Error(silent ? "That light didn't answer, so it may have lost power." : "That light is offline.");
      if (silent)
        throw new Error(byRoom ? `The lights in ${targets[0].room} didn't answer, so they may have lost power.` : "Those lights didn't answer, so they may have lost power.");
      throw new Error(byRoom ? `The lights in ${targets[0].room} are offline.` : "Those lights are offline.");
    }
    this.emit();
    return this.snapshot();
  }
}
