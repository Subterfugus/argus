/**
 * AiDot cloud client: sign-in, token refresh, houses → devices → products.
 *
 * Ported from python-aidot (https://github.com/AiDot-Development-Team/python-aidot),
 * MIT License, Copyright (c) 2024 Aidot Development Team. Constants (app id, RSA public key,
 * country → region table, endpoints, error codes) are taken from aidot/login_const.py,
 * aidot/const.py and aidot/client.py.
 *
 * The cloud is used only to sign in and to fetch the device list (with each bulb's local AES key
 * and password). Control itself is local (see local.ts). The base URL is injectable so tests
 * never touch the real service.
 */
import crypto from "node:crypto";

export const APP_ID = "1383974540041977857";

const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCtQAnPCi8ksPnS1Du6z96PsKfN
p2Gp/f/bHwlrAdplbX3p7/TnGpnbJGkLq8uRxf6cw+vOthTsZjkPCF7CatRvRnTj
c9fcy7yE0oXa5TloYyXD6GkxgftBbN/movkJJGQCc7gFavuYoAdTRBOyQoXBtm0m
kXMSjXOldI/290b9BQIDAQAB
-----END PUBLIC KEY-----
`;

/** Real endpoint template; `region` is "us" | "eu" | "jp". */
export function defaultCloudBaseUrl(region: string): string {
  return `https://prod-${region}-api.arnoo.com/v35`;
}

/** Server error codes (aidot/const.py ServerErrorCode + client.py). */
export const ERR_TOKEN_EXPIRED = 21026;
export const ERR_LOGIN_INVALID = 21025;
const ERR_LOGIN_INVALID_OTHER = [21027, 21041];
export const ERR_USER_PWD_INCORRECT = 560080;

// Country code : country name : region — from python-aidot SUPPORTED_COUNTRYS.
const COUNTRY_TABLE =
  "AL:Albania:EU|AG:Antigua and Barbuda:US|AR:Argentina:US|AT:Austria:EU|AI:Anguilla:US|AF:Afghanistan:JP|" +
  "AM:Armenia:JP|AZ:Azerbaijan:JP|AU:Australia:JP|BO:Bolivia:US|BR:Brazil:US|BG:Bulgaria:EU|BS:Bahamas:US|" +
  "BE:Belgium:EU|BZ:Belize:US|BB:Barbados:US|BM:Bermuda:US|BN:Brunei:JP|BH:Bahrain:JP|BD:Bangladesh:JP|" +
  "BT:Bhutan:JP|CA:Canada:US|CL:Chile:US|CO:Colombia:US|CR:Costa Rica:US|CU:Cuba:US|CZ:Czech Republic:EU|" +
  "HR:Croatia:EU|KY:Cayman Islands:US|KH:Cambodia:JP|CY:Cyprus:JP|DK:Denmark:EU|DO:Dominican Republic:US|" +
  "EC:Ecuador:US|SV:El Salvador:US|EE:Estonia:EU|FI:Finland:EU|FR:France:EU|GF:French Guiana:US|GR:Greece:EU|" +
  "GT:Guatemala:US|GY:Guyana:US|DE:Germany:EU|GD:Grenada:US|GE:Georgia:JP|HT:Haiti:US|HN:Honduras:US|" +
  "HU:Hungary:EU|IS:Iceland:EU|IE:Ireland:EU|IT:Italy:EU|IN:India:JP|ID:Indonesia:JP|IR:Iran:JP|IQ:Iraq:JP|" +
  "IL:Israel:EU|JM:Jamaica:US|JP:Japan:JP|JO:Jordan:JP|KZ:Kazakhstan:JP|KR:Korea:JP|KW:Kuwait:JP|" +
  "KG:Kyrgyzstan:JP|LV:Latvia:EU|LT:Lithuania:EU|LU:Luxembourg:EU|LI:Liechtenstein:EU|LA:Laos:JP|" +
  "LB:Lebanon:JP|MT:Malta:EU|MX:Mexico:US|MD:Moldova:EU|MC:Monaco:EU|MS:Montserrat:US|ME:Montenegro:EU|" +
  "MY:Malaysia:JP|MV:Maldives:JP|MN:Mongolia:JP|MM:Myanmar:JP|NL:Netherlands:EU|NI:Nicaragua:US|NO:Norway:EU|" +
  "MK:North Macedonia:EU|NZ:New Zealand:JP|NP:Nepal:JP|KP:North Korea:JP|OM:Oman:JP|PA:Panama:US|" +
  "PY:Paraguay:US|PE:Peru:US|PT:Portugal:EU|PK:Pakistan:JP|PS:Palestine:JP|PH:Philippines:JP|PL:Poland:EU|" +
  "QA:Qatar:JP|RO:Romania:EU|RU:Russia:EU|SM:San Marino:EU|SI:Slovenia:EU|ES:Spain:EU|LC:St.Lucia:US|" +
  "SR:Suriname:US|SE:Sweden:EU|SK:Slovakia:EU|RS:Serbia:EU|KN:St.Kitts and Nevis:US|" +
  "VC:St.Vincent and the Grenadines:US|SA:Saudi Arabia:JP|SG:Singapore:JP|LK:Sri Lanka:JP|SY:Syria:JP|" +
  "CH:Switzerland:EU|TT:Trinidad and Tobago:US|TC:Turks & Caicos:US|TJ:Tajikistan:JP|TH:Thailand:JP|" +
  "TG:Togo:JP|TR:Turkey:EU|TM:Turkmenistan:JP|UA:Ukraine:EU|GB:United Kingdom:EU|US:United States:US|" +
  "UY:Uruguay:US|AE:United Arab Emirates:JP|UZ:Uzbekistan:JP|VE:Venezuela:US|VG:Virgin Islands:US|" +
  "VN:Vietnam:JP|YE:Yemen:JP";

export interface Country {
  code: string;
  name: string;
  /** Lower-case API region: "us" | "eu" | "jp". */
  region: string;
}

export const COUNTRIES: Country[] = COUNTRY_TABLE.split("|").map((row) => {
  const [code, name, region] = row.split(":");
  return { code, name, region: region.toLowerCase() };
});

const ALIASES: Record<string, string> = { USA: "US", UK: "GB", "UNITED STATES OF AMERICA": "US", "GREAT BRITAIN": "GB", ENGLAND: "GB" };

/** Accepts "US", "us", "United States", "UK"… Returns undefined for anything unknown. */
export function resolveCountry(input: string): Country | undefined {
  const raw = (input ?? "").trim();
  if (!raw) return undefined;
  const up = raw.toUpperCase();
  const code = ALIASES[up] ?? up;
  return COUNTRIES.find((c) => c.code === code) ?? COUNTRIES.find((c) => c.name.toUpperCase() === up);
}

/** RSA/PKCS#1 v1.5 with the app's public key, base64 — what the app sends instead of the password. */
export function encryptPassword(password: string): string {
  return crypto
    .publicEncrypt({ key: PUBLIC_KEY_PEM, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(password, "utf8"))
    .toString("base64");
}

export class AidotCloudError extends Error {
  constructor(
    message: string,
    readonly kind: "auth" | "credentials" | "network" | "server",
    readonly code?: number,
  ) {
    super(message);
    this.name = "AidotCloudError";
  }
}

export interface CloudSession {
  userId: string;
  accessToken: string;
  refreshToken: string;
}

/** Raw device as returned by GET /devices?houseId=… (only the fields we use). */
export interface CloudDevice {
  id: string;
  name?: string;
  mac?: string;
  type?: string;
  modelId?: string;
  productId?: string;
  houseId?: string;
  roomId?: string;
  roomName?: string;
  online?: boolean;
  aesKey?: (string | null)[];
  password?: string;
  simpleVersion?: string;
  properties?: Record<string, unknown>;
  product?: CloudProduct;
  [k: string]: unknown;
}

export interface CloudProduct {
  id: string;
  serviceModules?: { identity?: string; properties?: { minValue?: number | string; maxValue?: number | string }[] }[];
  [k: string]: unknown;
}

export interface CloudHouse {
  id: string;
  name?: string;
  isOwner?: boolean;
  [k: string]: unknown;
}

export interface AidotCloudOptions {
  region: string;
  /** Override the API base for a region (tests point this at a fake server on 127.0.0.1). */
  baseUrl?: (region: string) => string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  session?: CloudSession;
  /** Called after a token refresh so the caller can persist the new tokens. */
  onTokens?: (s: CloudSession) => void;
}

export class AidotCloud {
  readonly region: string;
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;
  session: CloudSession | undefined;
  private readonly onTokens?: (s: CloudSession) => void;

  constructor(opts: AidotCloudOptions) {
    this.region = opts.region;
    this.base = (opts.baseUrl ?? defaultCloudBaseUrl)(opts.region).replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.session = opts.session;
    this.onTokens = opts.onTokens;
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown, auth = true): Promise<{ ok: boolean; status: number; data: any }> {
    const headers: Record<string, string> = { Appid: APP_ID, Terminal: "app" };
    if (auth) {
      if (!this.session?.accessToken) throw new AidotCloudError("Not signed in to AiDot.", "auth");
      headers.Token = this.session.accessToken;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new AidotCloudError("Couldn't reach AiDot. Check the internet connection.", "network");
    }
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  }

  private codeOf(data: any): number | undefined {
    if (data && typeof data === "object" && !Array.isArray(data) && data.code !== undefined) {
      const n = Number(data.code);
      return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
  }

  /** POST /users/loginWithFreeVerification. The password is RSA-encrypted and never kept. */
  async login(email: string, password: string, countryName: string, terminalId: string): Promise<CloudSession> {
    const r = await this.request(
      "POST",
      "/users/loginWithFreeVerification",
      {
        countryKey: `region:${countryName.trim()}`,
        username: email,
        password: encryptPassword(password),
        terminalId,
        webVersion: "0.5.0",
        area: "Asia/Shanghai",
        UTC: "UTC+8",
      },
      false,
    );
    const code = this.codeOf(r.data);
    if (code === ERR_USER_PWD_INCORRECT) throw new AidotCloudError("That AiDot email or password didn't work.", "credentials", code);
    if (!r.ok || !r.data?.accessToken || r.data?.id === undefined) {
      const msg = typeof r.data?.desc === "string" ? r.data.desc : typeof r.data?.message === "string" ? r.data.message : `HTTP ${r.status}`;
      throw new AidotCloudError(`AiDot sign-in failed (${msg}).`, "server", code);
    }
    this.session = { userId: String(r.data.id), accessToken: String(r.data.accessToken), refreshToken: String(r.data.refreshToken ?? "") };
    return this.session;
  }

  /** POST /users/refreshToken. Throws kind "auth" when the refresh token is no longer accepted. */
  async refreshTokens(): Promise<CloudSession> {
    if (!this.session?.refreshToken) throw new AidotCloudError("AiDot session expired.", "auth");
    const r = await this.request("POST", "/users/refreshToken", { refreshToken: this.session.refreshToken }, false);
    if (!r.ok || !r.data?.accessToken) throw new AidotCloudError("AiDot session expired.", "auth", this.codeOf(r.data));
    this.session = {
      ...this.session,
      accessToken: String(r.data.accessToken),
      refreshToken: r.data.refreshToken ? String(r.data.refreshToken) : this.session.refreshToken,
    };
    this.onTokens?.(this.session);
    return this.session;
  }

  /** Authenticated GET with one transparent token refresh on "token expired". */
  private async get(path: string, retried = false): Promise<any> {
    const r = await this.request("GET", path);
    const code = this.codeOf(r.data);
    if (code === ERR_TOKEN_EXPIRED && !retried) {
      await this.refreshTokens();
      return this.get(path, true);
    }
    if (code === ERR_TOKEN_EXPIRED || code === ERR_LOGIN_INVALID || (code !== undefined && ERR_LOGIN_INVALID_OTHER.includes(code)) || r.status === 401) {
      throw new AidotCloudError("AiDot session expired.", "auth", code);
    }
    if (!r.ok) throw new AidotCloudError(`AiDot request failed (HTTP ${r.status}).`, "server", code);
    return r.data;
  }

  async houses(): Promise<CloudHouse[]> {
    const d = await this.get("/houses");
    return Array.isArray(d) ? d : [];
  }

  async devices(houseId: string): Promise<CloudDevice[]> {
    const d = await this.get(`/devices?houseId=${encodeURIComponent(houseId)}`);
    return Array.isArray(d) ? d : [];
  }

  async products(ids: string[]): Promise<CloudProduct[]> {
    if (!ids.length) return [];
    const d = await this.get(`/products/${ids.map(encodeURIComponent).join(",")}`);
    return Array.isArray(d) ? d : [];
  }

  /** Every device in the houses this account owns, with `product` and `houseName` attached. */
  async allDevices(): Promise<(CloudDevice & { houseName?: string })[]> {
    const out: (CloudDevice & { houseName?: string })[] = [];
    for (const h of await this.houses()) {
      if (h.isOwner === false) continue;
      for (const d of await this.devices(String(h.id))) out.push({ ...d, houseName: typeof h.name === "string" ? h.name : undefined });
    }
    const productIds = [...new Set(out.map((d) => d.productId).filter((x): x is string => typeof x === "string" && !!x))];
    if (productIds.length) {
      const products = await this.products(productIds);
      for (const d of out) {
        const p = products.find((x) => x.id === d.productId);
        if (p) d.product = p;
      }
    }
    return out;
  }
}
