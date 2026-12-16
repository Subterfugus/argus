/**
 * Which site a page is (vault/domain.ts), research's never-open list (browser/research-sites.ts), and the card-number
 * and sensitive-step checks (computer/screen-sensitive.ts, browser/sensitive.ts).
 *
 * Bugs behind them: 8f247d8 / 024f61d / 7198102 (a login filled only on its own site, never on a lookalike, http,
 * user@host or sign-up page), the never-open list (26deecc) missing "mail.google.com." with a trailing dot, and a
 * card number followed by its CVV ("4111 1111 1111 1111 123") not looking like a card number.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { normalHost, pageMatches, registrableDomain, siteOf } from "../../src/vault/domain.ts";
import { neverHost, RESEARCH_NEVER_DEFAULT, researchRefuses } from "../../src/browser/research-sites.ts";
import { hasCardNumber } from "../../src/computer/screen-sensitive.ts";
import { refuseTyping, sensitiveReason } from "../../src/browser/sensitive.ts";

// (Labels with "--" in places 3-4 are punycode, which must decode: left out.)
const label = fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,8}[a-z0-9])?$/).filter((l) => l.slice(2, 4) !== "--");
const SUFFIXES = ["com", "org", "io", "co.uk", "com.au", "github.io", "blogspot.com", "kawasaki.jp", "ck", "dev", "app", "xn--p1ai"];
const host = fc.tuple(fc.array(label, { minLength: 0, maxLength: 3 }), label, fc.constantFrom(...SUFFIXES)).map(([subs, name, suf]) => [...subs, name, suf].join("."));

test("property: a host's registrable domain is the host itself or a dot-suffix of it (it never names another site)", () => {
  fc.assert(
    fc.property(host, fc.boolean(), fc.boolean(), (h, up, dot) => {
      const raw = (up ? h.toUpperCase() : h) + (dot ? "." : "");
      const rd = registrableDomain(raw);
      if (rd === null) return true;
      const n = normalHost(raw);
      return n === rd || n.endsWith(`.${rd}`);
    }),
    { numRuns: 5000 },
  );
});

test("property: registrableDomain is idempotent, and every subdomain of a site has that site", () => {
  fc.assert(
    fc.property(host, fc.array(label, { maxLength: 3 }), (h, more) => {
      const rd = registrableDomain(h);
      if (rd === null) return true;
      return registrableDomain(rd) === rd && registrableDomain([...more, rd].join(".")) === rd;
    }),
    { numRuns: 5000 },
  );
});

/** Ways an attacker dresses up a page for a login saved for `site`. */
const lookalike = (site: string) =>
  fc.oneof(
    fc.tuple(label, fc.constantFrom("evil.io", "attacker.co.uk", "github.io")).map(([l, e]) => `${site}.${l}.${e}`), // github.com.x.evil.io
    label.map((l) => `${site.replace(/\./g, "-")}.${l}.com`), // github-com.x.com
    label.map((l) => `${l}${site}`), // xgithub.com
    fc.constantFrom(site.replace(/o/, "0"), site.replace(/i/, "l"), site.replace(/m$/, "rn"), site.replace(/a/, "а")), // homographs (one is Cyrillic а)
  );

test("property: a login saved for a site is never filled on a lookalike host, http, or a URL carrying a user name", () => {
  const SITES = ["github.com", "bbc.co.uk", "paypal.com", "alice.github.io", "login.microsoftonline.com"];
  fc.assert(
    fc.property(fc.constantFrom(...SITES), fc.nat(), (saved, seed) => {
      const site = siteOf(saved)!;
      const fake = fc.sample(lookalike(site), { numRuns: 1, seed })[0]!;
      const fakeSite = registrableDomain(new URL(`https://${fake}/`).hostname);
      if (fakeSite === site) return true; // the transformation happened to keep it the same site (no letter to swap)
      if (pageMatches(`https://${fake}/login`, [saved]).ok) return false;
      if (pageMatches(`http://${saved}/login`, [saved]).ok) return false;
      if (pageMatches(`https://${saved}@${fake}/login`, [saved]).ok) return false;
      if (pageMatches(`https://user:pw@${saved}/login`, [saved]).ok) return false;
      // And it is filled on its own site and subdomains, over https.
      return pageMatches(`https://www.${site}/x`, [saved]).ok && pageMatches(`https://${site}./x`, [saved]).ok;
    }),
    { numRuns: 3000 },
  );
});

test("property: pageMatches never throws, and ok only for https pages on one of the login's sites", () => {
  const anyUrl = fc.oneof(fc.webUrl(), fc.string(), host.map((h) => `https://${h}/`));
  fc.assert(
    fc.property(anyUrl, fc.array(fc.oneof(host, fc.webUrl(), fc.string()), { maxLength: 3 }), (page, saved) => {
      const r = pageMatches(page, saved);
      if (!r.ok) return true;
      const u = new URL(page);
      return u.protocol === "https:" && !u.username && !u.password && saved.map(siteOf).includes(registrableDomain(u.hostname));
    }),
    { numRuns: 3000 },
  );
});

// ───────────── research's never-open list ─────────────

test("property: a listed site is refused on every subdomain, in any case, with www., a port, a path, and a trailing dot (bug: 'mail.google.com.' got through)", () => {
  fc.assert(
    fc.property(fc.constantFrom(...RESEARCH_NEVER_DEFAULT), fc.array(label, { maxLength: 2 }), fc.boolean(), fc.boolean(), fc.constantFrom("", ".", ".."), fc.constantFrom("", ":443", ":8443"), (n, subs, www, up, dot, port) => {
      let h = [...(www ? ["www"] : []), ...subs, n].join(".") + dot;
      if (up) h = h.toUpperCase();
      let url: URL;
      try {
        url = new URL(`https://${h}${port}/mail/u/0?x=1`);
      } catch {
        return true;
      }
      return researchRefuses(url, RESEARCH_NEVER_DEFAULT) !== null;
    }),
    { numRuns: 3000 },
  );
  assert.notEqual(researchRefuses(new URL("https://mail.google.com./"), RESEARCH_NEVER_DEFAULT), null);
});

test("property: the list only refuses its own sites and their subdomains (a lookalike suffix isn't one)", () => {
  fc.assert(
    fc.property(fc.constantFrom(...RESEARCH_NEVER_DEFAULT), label, (n, l) => {
      // "xmail.google.com" and "mail.google.com.x.io" are other sites.
      return researchRefuses(new URL(`https://${l}${n}/`), [n]) === null && researchRefuses(new URL(`https://${n}.${l}.io/`), [n]) === null;
    }),
    { numRuns: 2000 },
  );
});

test("property: what the owner types for the list, refused or not, comes out as a host the check can use (round trip)", () => {
  fc.assert(
    fc.property(host, fc.constantFrom("", "https://", "http://", "HTTPS://"), fc.constantFrom("", "www.", "*."), fc.constantFrom("", "/", "/mail/u/0", "?q=1", ":8080/x"), (h, scheme, pre, tail) => {
      const n = neverHost(`${scheme}${pre}${h}${tail}`);
      if (n === null) return true;
      return neverHost(n) === n && researchRefuses(new URL(`https://${h}/`), [n]) !== null;
    }),
    { numRuns: 3000 },
  );
});

// ───────────── card numbers and fields ─────────────

/** A Luhn-valid number of `len` digits (the last digit made to fit). */
function luhnNumber(body: number[]): string {
  const d = [...body];
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = d[d.length - 1 - i]!;
    if (i % 2 === 0) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return d.join("") + String((10 - (sum % 10)) % 10);
}
const card = fc.integer({ min: 13, max: 19 }).chain((len) => fc.array(fc.integer({ min: 0, max: 9 }), { minLength: len - 1, maxLength: len - 1 }).map(luhnNumber)).filter((c) => !/^(\d)\1+$/.test(c));
const grouped = (c: string, g: number, sep: string) => (g ? c.match(new RegExp(`.{1,${g}}`, "g"))!.join(sep) : c);

test("property: a card number typed with any grouping is found, with text or other numbers around it (bug: a CVV after it hid it)", () => {
  fc.assert(
    fc.property(card, fc.constantFrom(0, 4, 4, 5, 6), fc.constantFrom(" ", "-"), fc.constantFrom("", "card ", "pay with ", "123 ", "exp 12/27 "), fc.constantFrom("", " 123", " 12/27", " cvv 999", "-0420", " thanks"), (c, g, sep, before, after) => {
      // Ungrouped digits glued to more digits are a different, longer number: not this case.
      if (g === 0 && (/\d$/.test(before) || /^[ -]?\d/.test(after))) return true;
      return hasCardNumber(`${before}${grouped(c, g, sep)}${after}`);
    }),
    { numRuns: 4000 },
  );
  assert.equal(hasCardNumber("4111 1111 1111 1111 123"), true);
  assert.equal(hasCardNumber("123 4111 1111 1111 1111"), true);
});

test("property: refuseTyping refuses every password, card and identity field, whatever its name", () => {
  const facts = fc.record({
    tag: fc.constantFrom("input", "textarea"),
    name: fc.string({ maxLength: 20 }),
    label: fc.string({ maxLength: 20 }),
    password: fc.boolean(),
    cardField: fc.boolean(),
    idField: fc.boolean(),
  });
  fc.assert(
    fc.property(facts, (f) => {
      const r = refuseTyping(f as never);
      return f.password || f.cardField || f.idField ? r !== null : true;
    }),
    { numRuns: 3000 },
  );
});

test("property: a step that deletes, cancels an order or changes a password asks, whatever the page and wherever the words sit", () => {
  const verb = fc.constantFrom("Delete", "Remove", "Unsubscribe", "Cancel my order", "Cancel subscription", "Close account", "Change password", "Turn off 2-step verification", "Empty trash", "Deactivate");
  fc.assert(
    fc.property(verb, fc.string({ maxLength: 15 }).filter((s) => !/\w/.test(s)), fc.boolean(), fc.webUrl(), fc.constantFrom("click", "submit", "choose") as fc.Arbitrary<"click" | "submit" | "choose">, (v, noise, inName, pageUrl, kind) => {
      const f = { tag: "button", role: "button", name: inName ? `${noise}${v}${noise}` : "", label: inName ? "" : `${v}`, pageUrl, context: "", submits: false, type: "" };
      return sensitiveReason(f as never, kind) !== null;
    }),
    { numRuns: 3000 },
  );
});
