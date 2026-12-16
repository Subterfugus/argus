/**
 * Self-signed TLS identity for the phone-facing server (:7718). Generated once into <dataDir>/tls/,
 * valid 10 years. Phones pin the SHA-256 fingerprint of the DER certificate (hex lowercase, no colons),
 * delivered via the pairing QR payload, so CA trust is irrelevant.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { X509Certificate } from "node:crypto";
import { generate } from "selfsigned";
import type { Logger } from "./util/log.ts";

export interface TlsIdentity {
  key: string;
  cert: string;
  /** sha-256 of DER cert, lowercase hex, no colons */
  fingerprint: string;
}

export function certFingerprint(certPem: string): string {
  return new X509Certificate(certPem).fingerprint256.replace(/:/g, "").toLowerCase();
}

export async function loadOrCreateTls(dataDir: string, log: Logger): Promise<TlsIdentity> {
  const dir = path.join(dataDir, "tls");
  const keyFile = path.join(dir, "key.pem");
  const certFile = path.join(dir, "cert.pem");
  try {
    const key = fs.readFileSync(keyFile, "utf8");
    const cert = fs.readFileSync(certFile, "utf8");
    const x = new X509Certificate(cert);
    if (new Date(x.validTo).getTime() > Date.now() + 30 * 86400_000) {
      return { key, cert, fingerprint: certFingerprint(cert) };
    }
    log.info("tls cert near expiry; regenerating");
  } catch {}
  const host = os.hostname();
  const now = new Date();
  const later = new Date(now.getTime() + 3650 * 86400_000);
  const pems = await generate([{ name: "commonName", value: `Argus on ${host}` }], {
    keyType: "ec",
    curve: "P-256",
    algorithm: "sha256",
    notBeforeDate: new Date(now.getTime() - 86400_000),
    notAfterDate: later,
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: host },
          { type: 2, value: "localhost" },
          { type: 7, ip: "127.0.0.1" },
        ],
      },
    ],
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  fs.writeFileSync(certFile, pems.cert);
  const fp = certFingerprint(pems.cert);
  log.info("generated tls identity", { fingerprint: fp });
  return { key: pems.private, cert: pems.cert, fingerprint: fp };
}
