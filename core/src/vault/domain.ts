/**
 * Which site a page or a saved login belongs to: its registrable domain (eTLD+1, by the Public Suffix List in
 * suffixes.ts), so github.com, www.github.com and gist.github.com are one site, bbc.co.uk is one site under co.uk,
 * and alice.github.io and bob.github.io are two.
 *
 * This is what binds a login to where it may be filled (vault/fill.ts): a page gets a login only when its own
 * registrable domain equals one of the login's saved sites, over https. Hosts compare as punycode (what `new URL()`
 * gives), so a lookalike with a Cyrillic letter is a different site, and "github.com.evil.io" is evil.io.
 */
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { SUFFIX_DATA } from "./suffixes.ts";

interface Rules {
  normal: Set<string>;
  wild: Set<string>;
  except: Set<string>;
}
let rules: Rules | null = null;

function load(): Rules {
  if (rules) return rules;
  const r: Rules = { normal: new Set(), wild: new Set(), except: new Set() };
  for (const line of SUFFIX_DATA.split("\n")) {
    const [tld, ...rest] = line.split(" ");
    if (!tld) continue;
    for (const x of rest) {
      if (x.startsWith("!")) r.except.add(`${x.slice(1)}.${tld}`);
      else if (x.startsWith("*.")) r.wild.add(`${x.slice(2)}.${tld}`);
      else if (x === "*") r.wild.add(tld);
      else r.normal.add(`${x}.${tld}`);
    }
  }
  return (rules = r);
}

/** A host as compared: lower case, punycode, no trailing dot or IPv6 brackets. Empty when it isn't a valid host. */
export function normalHost(host: string): string {
  const h = String(host ?? "").trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!h) return "";
  if (isIP(h)) return h;
  const ascii = domainToASCII(h);
  return ascii && !ascii.includes("..") ? ascii : "";
}

/** How many labels the public suffix of `labels` has (the Public Suffix List algorithm; the default rule is "*"). */
function suffixLength(labels: string[]): number {
  const r = load();
  let best = 1;
  for (let i = 0; i < labels.length; i++) {
    const cand = labels.slice(i).join(".");
    const n = labels.length - i;
    // An exception rule's suffix is the rule minus its first label, and it wins over everything else.
    if (r.except.has(cand)) return n - 1;
    if (r.normal.has(cand) && n > best) best = n;
    // "*.ck": any one label under ck is a suffix.
    if (i > 0 && r.wild.has(cand) && n + 1 > best) best = n + 1;
  }
  return best;
}

/**
 * The registrable domain (eTLD+1) of a host: "gist.github.com" → "github.com", "news.bbc.co.uk" → "bbc.co.uk",
 * "alice.github.io" → "alice.github.io". An IP address, or localhost, is its own site. Null for a host that is itself
 * a public suffix ("co.uk", "github.io"), any other single-label name ("uk", "github", an intranet name), or isn't a
 * host at all.
 */
export function registrableDomain(host: string): string | null {
  const h = normalHost(host);
  if (!h) return null;
  if (isIP(h)) return h;
  const labels = h.split(".");
  if (labels.some((l) => !l)) return null;
  if (labels.length === 1) return h === "localhost" ? h : null;
  const n = suffixLength(labels);
  if (n >= labels.length) return null;
  return labels.slice(labels.length - n - 1).join(".");
}

/** A URL the owner saved or typed ("github.com", "https://github.com/login"): parsed, https assumed when it has none. */
export function parseSiteUrl(raw: string): URL | null {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

/** The site (registrable domain) of a saved login URL or a typed site name, or null. */
export function siteOf(raw: string): string | null {
  const u = parseSiteUrl(raw);
  return u ? registrableDomain(u.hostname) : null;
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|::1)$/;

export interface PageCheck {
  ok: boolean;
  /** The page's site (registrable domain), when it has one. */
  site?: string;
  /** Why the page can't have this login (said to the user and the model; never a secret). */
  why?: string;
}

/**
 * May a login whose saved URLs are `itemUrls` be filled on `pageUrl`? Only when the page is https (plain http only on
 * this PC's loopback, and only when `allowHttpLoopback` is set: tests) and its registrable domain is one of the
 * login's sites.
 */
export function pageMatches(pageUrl: string, itemUrls: readonly string[], opts: { allowHttpLoopback?: boolean } = {}): PageCheck {
  let u: URL;
  try {
    u = new URL(pageUrl);
  } catch {
    return { ok: false, why: "The tab isn't on a web page." };
  }
  const host = normalHost(u.hostname);
  if (u.protocol !== "https:") {
    const testLoopback = u.protocol === "http:" && opts.allowHttpLoopback && LOOPBACK.test(host);
    if (!testLoopback) return { ok: false, why: `${host || "That page"} isn't a secure (https) page, so I won't fill a password there.` };
  }
  if (u.username || u.password) return { ok: false, why: "The page's address carries a user name, which phishing pages use; I won't fill a password there." };
  const site = registrableDomain(host);
  if (!site) return { ok: false, why: `${host} isn't a site a login can belong to.` };
  const sites = new Set(itemUrls.map(siteOf).filter((s): s is string => !!s));
  if (!sites.size) return { ok: false, site, why: "That login has no website saved in Proton Pass, so I can't tell where it belongs. Add the site's address to it in Proton Pass." };
  if (!sites.has(site)) return { ok: false, site, why: `The page is on ${site}, but that login is for ${[...sites].join(", ")}.` };
  return { ok: true, site };
}

/** Every site (registrable domain) a login's saved URLs name, in order, without repeats. */
export function itemSites(urls: readonly string[]): string[] {
  return [...new Set(urls.map(siteOf).filter((s): s is string => !!s))];
}

/** A username shortened for a card or a notification (it may show on a phone's lock screen): "m…@…" / "ma…". */
export function maskAccount(user: string): string {
  const u = String(user ?? "").trim();
  if (!u) return "";
  if (u.indexOf("@") > 0) return `${u[0]}…@…`;
  return u.length <= 2 ? `${u[0]}…` : `${u.slice(0, 2)}…`;
}
