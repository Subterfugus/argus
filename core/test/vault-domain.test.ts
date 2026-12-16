/**
 * Proton Pass domain binding (src/vault/domain.ts): a login fills only on an https page whose registrable domain
 * (eTLD+1, from the Public Suffix List) is one of the login's saved sites.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { itemSites, maskAccount, pageMatches, registrableDomain, siteOf } from "../src/vault/domain.ts";

test("registrable domain: multi-part suffixes, private suffixes, wildcards and exceptions", () => {
  const cases: [string, string | null][] = [
    ["github.com", "github.com"],
    ["gist.github.com", "github.com"],
    ["WWW.GitHub.COM.", "github.com"],
    ["github.com.evil.io", "evil.io"],
    ["login.github.com.evil.io", "evil.io"],
    ["news.bbc.co.uk", "bbc.co.uk"],
    ["bbc.co.uk", "bbc.co.uk"],
    ["co.uk", null],
    ["uk", null],
    ["amazon.co.jp", "amazon.co.jp"],
    ["shop.example.com.au", "example.com.au"],
    // Private suffixes: each user's site is its own.
    ["alice.github.io", "alice.github.io"],
    ["github.io", null],
    ["bob.blogspot.com", "bob.blogspot.com"],
    // Wildcard (*.kawasaki.jp) and its exception (!city.kawasaki.jp).
    ["foo.kawasaki.jp", null],
    ["www.foo.kawasaki.jp", "www.foo.kawasaki.jp"],
    ["city.kawasaki.jp", "city.kawasaki.jp"],
    // IPs and single labels are their own site.
    ["127.0.0.1", "127.0.0.1"],
    ["localhost", "localhost"],
    ["github", null],
    ["nas", null],
  ];
  for (const [host, want] of cases) assert.equal(registrableDomain(host), want, host);
});

test("registrable domain: lookalikes and punycode are different sites", () => {
  assert.equal(registrableDomain("githuh.com"), "githuh.com");
  assert.notEqual(registrableDomain("githuh.com"), "github.com");
  // Cyrillic і in "gіthub.com" becomes punycode: never github.com.
  const homograph = registrableDomain("gіthub.com");
  assert.ok(homograph?.startsWith("xn--"), String(homograph));
  assert.notEqual(homograph, "github.com");
  assert.equal(registrableDomain("xn--gthub-n2e.com"), homograph);
  // A unicode domain and its punycode are the same site.
  assert.equal(registrableDomain("bücher.de"), "xn--bcher-kva.de");
  assert.equal(siteOf("https://www.bücher.de/login"), "xn--bcher-kva.de");
});

test("siteOf: addresses as saved in Proton Pass", () => {
  assert.equal(siteOf("https://github.com/login"), "github.com");
  assert.equal(siteOf("github.com"), "github.com");
  assert.equal(siteOf("http://accounts.google.com"), "google.com");
  assert.equal(siteOf("https://bbc.co.uk:8443/x"), "bbc.co.uk");
  assert.equal(siteOf("not a url at all"), null);
  assert.equal(siteOf("co.uk"), null);
  assert.deepEqual(itemSites(["https://github.com/login", "https://gist.github.com", "android://com.github.app", "nonsense"]), ["github.com"]);
});

test("pageMatches: only https pages on one of the login's sites", () => {
  const gh = ["https://github.com/login"];
  assert.deepEqual(pageMatches("https://github.com/login", gh), { ok: true, site: "github.com" });
  assert.equal(pageMatches("https://gist.github.com/auth", gh).ok, true, "a subdomain of the saved site");
  for (const bad of [
    "https://github.com.evil.io/login",
    "https://githuh.com/login",
    "https://gіthub.com/login",
    "https://evil.io/?next=https://github.com",
    "https://github.co/login",
    "https://alice.github.io/login",
  ])
    assert.equal(pageMatches(bad, gh).ok, false, bad);
  // Not https.
  const http = pageMatches("http://github.com/login", gh);
  assert.equal(http.ok, false);
  assert.match(http.why!, /isn't a secure \(https\) page/);
  assert.equal(pageMatches("http://127.0.0.1:5000/login", ["http://127.0.0.1:5000"]).ok, false, "plain http on this PC only in tests");
  assert.equal(pageMatches("http://127.0.0.1:5000/login", ["http://127.0.0.1:5000"], { allowHttpLoopback: true }).ok, true);
  assert.equal(pageMatches("http://github.com/login", gh, { allowHttpLoopback: true }).ok, false, "the test switch never allows http elsewhere");
  // Userinfo tricks, other schemes, a login with no site.
  assert.equal(pageMatches("https://github.com@evil.io/login", gh).ok, false);
  assert.equal(pageMatches("https://user:pw@github.com/login", gh).ok, false);
  assert.equal(pageMatches("data:text/html,<input type=password>", gh).ok, false);
  assert.equal(pageMatches("file:///C:/login.html", gh).ok, false);
  assert.equal(pageMatches("https://github.com/login", []).ok, false);
  // A login saved for a multi-part suffix site.
  assert.equal(pageMatches("https://account.bbc.co.uk/signin", ["https://www.bbc.co.uk"]).ok, true);
  assert.equal(pageMatches("https://bbc.co.uk.evil.co.uk/signin", ["https://www.bbc.co.uk"]).ok, false);
  assert.equal(pageMatches("https://evil.co.uk/signin", ["https://www.bbc.co.uk"]).ok, false);
});

test("maskAccount shows only the first letter", () => {
  assert.equal(maskAccount("mark@example.com"), "m…@…");
  assert.equal(maskAccount("octocat"), "oc…");
  assert.equal(maskAccount(""), "");
});
