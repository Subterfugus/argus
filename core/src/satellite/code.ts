/**
 * Pairing code as text, for pairing a second PC (no camera to scan the QR):
 *   "jarvis1:" + base64url(JSON.stringify(PairingPayload))
 * Decoding validates every field strictly: the text comes from the user's clipboard.
 */
import { PAIRING_TEXT_PREFIX, type PairingPayload } from "@jarvis/protocol";

export function encodePairingText(p: PairingPayload): string {
  return PAIRING_TEXT_PREFIX + Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
}

const HOST_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const IPV6_RE = /^[0-9a-fA-F:]{2,39}$/;

export function validHost(h: unknown): h is string {
  return typeof h === "string" && h.length > 0 && h.length <= 253 && (HOST_RE.test(h) || IPV6_RE.test(h));
}

/** Parse a pasted pairing code. Throws with a user-presentable message. */
export function decodePairingText(input: string): PairingPayload {
  const raw = String(input ?? "").replace(/\s+/g, "");
  if (!raw) throw new Error("Paste the pairing code from your main PC.");
  if (!raw.toLowerCase().startsWith(PAIRING_TEXT_PREFIX)) throw new Error(`That isn't an Argus PC pairing code (it should start with "${PAIRING_TEXT_PREFIX}").`);
  const body = raw.slice(PAIRING_TEXT_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{10,4000}$/.test(body)) throw new Error("That pairing code is damaged. Copy it again.");
  let obj: unknown;
  try {
    obj = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new Error("That pairing code is damaged. Copy it again.");
  }
  const o = obj as Record<string, unknown>;
  if (!o || typeof o !== "object" || o.v !== 1) throw new Error("That pairing code is from a different version of Argus.");
  const name = typeof o.name === "string" ? o.name.trim().slice(0, 80) : "";
  const hosts = Array.isArray(o.hosts) ? o.hosts.filter(validHost).slice(0, 8) : [];
  const port = Number(o.port);
  const fp = typeof o.fp === "string" ? o.fp.toLowerCase() : "";
  const code = typeof o.code === "string" ? o.code.toUpperCase() : "";
  if (!hosts.length || !Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(fp) || !/^[A-Z0-9]{4,12}$/.test(code))
    throw new Error("That pairing code is damaged. Copy it again.");
  return { v: 1, name: name || "Main PC", hosts, port, fp, code };
}
