/**
 * One-time codes (RFC 6238) for a login saved in Argus itself, from what a site gives when 2-step sign-in is set up:
 * the setup key (base32, "JBSW Y3DP …") or its otpauth:// link.
 */
import { createHmac } from "node:crypto";

export interface TotpSecret {
  key: Buffer;
  digits: number;
  period: number;
  algorithm: "sha1" | "sha256" | "sha512";
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32(raw: string): Buffer | null {
  const s = raw.replace(/[\s-]+/g, "").replace(/=+$/, "").toUpperCase();
  if (s.length < 8 || [...s].some((c) => !B32.includes(c))) return null;
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const c of s) {
    acc = (acc << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 255);
      acc &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

/** The key as typed or pasted, or null when it isn't one. */
export function parseTotp(raw: string): TotpSecret | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (!/^otpauth:/i.test(s)) {
    const key = base32(s);
    return key ? { key, digits: 6, period: 30, algorithm: "sha1" } : null;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.hostname.toLowerCase() !== "totp") return null;
  const key = base32(u.searchParams.get("secret") ?? "");
  const digits = Number(u.searchParams.get("digits") ?? 6);
  const period = Number(u.searchParams.get("period") ?? 30);
  const algorithm = (u.searchParams.get("algorithm") ?? "SHA1").toLowerCase().replace("-", "");
  if (!key || !Number.isInteger(digits) || digits < 6 || digits > 8 || !Number.isInteger(period) || period < 10 || period > 120) return null;
  if (algorithm !== "sha1" && algorithm !== "sha256" && algorithm !== "sha512") return null;
  return { key, digits, period, algorithm };
}

export function totpCode(t: TotpSecret, now: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / t.period)));
  const mac = createHmac(t.algorithm, t.key).update(counter).digest();
  const at = mac[mac.length - 1]! & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 10 ** t.digits).padStart(t.digits, "0");
}
