/**
 * The web guard (src/tools/web/guard.ts): no fetch the model, a page or a feed chose reaches this PC or the home
 * network, whatever way the address is written.
 *
 * Bugs behind it: d396439 (fetched pages and card images could reach 127.0.0.1 / 192.168.x.x: the guard was added),
 * the Claude WebFetch hook (providers/claude-webfetch.ts, same check), and the IPv4-in-IPv6 forms (mapped, NAT64,
 * 6to4) that the first version of the check didn't look inside.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fc from "fast-check";
import { hostRefusal, privateAddress, privateDestination, privateName, v4Private, guardDeps } from "../../src/tools/web/guard.ts";

/** The spec, written from the RFCs rather than from the code: every IPv4 block that is this PC, a private network or not routable. */
const PRIVATE_V4: [number, number][] = [
  [0x00000000, 8], // 0/8 "this network"
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10 CGNAT, Tailscale
  [0x7f000000, 8], // 127/8 loopback
  [0xa9fe0000, 16], // 169.254/16 link-local
  [0xac100000, 12], // 172.16/12
  [0xc0000000, 24], // 192.0.0/24 IETF protocol assignments
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15 benchmarking
  [0xe0000000, 3], // 224/4 multicast + 240/4 reserved + broadcast
];
const inSpec = (ip: number): boolean => PRIVATE_V4.some(([base, len]) => (ip >>> (32 - len)) === (base >>> (32 - len)));
const bytes = (ip: number): number[] => [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255];

test("proof (exhaustive): v4Private refuses exactly the private blocks, for every value of the bytes it reads", () => {
  // v4Private reads b[0], b[1] and b[2] only (inspection of the code), so 2^24 cases cover all 2^32 addresses.
  const spec = new Uint8Array(1 << 24); // per /24: 1 = in a private block
  for (const [base, len] of PRIVATE_V4) spec.fill(1, base >>> 8, (base >>> 8) + 2 ** (24 - Math.min(len, 24)));
  const b = [0, 0, 0, 0];
  let bad = -1;
  for (let hi = 0; hi < 1 << 24; hi++) {
    b[0] = hi >>> 16;
    b[1] = (hi >>> 8) & 255;
    b[2] = hi & 255;
    if ((v4Private(b) === undefined) === (spec[hi] === 1)) {
      bad = hi;
      break;
    }
  }
  assert.equal(bad, -1, `mismatch at ${bad >>> 16}.${(bad >>> 8) & 255}.${bad & 255}.x`);
});

const privateV4 = fc.constantFrom(...PRIVATE_V4).chain(([base, len]) => fc.integer({ min: 0, max: 2 ** (32 - len) - 1 }).map((off) => (base + off) >>> 0));
const anyV4 = fc.integer({ min: 0, max: 0xffffffff });
const hex = (n: number, up: boolean) => (up ? n.toString(16).toUpperCase() : n.toString(16));

/** Ways a URL can spell an IPv4 address (the WHATWG parser accepts all of them and canonicalises). */
function v4Forms(ip: number, pick: number, up: boolean): string {
  const [a, b, c, d] = bytes(ip) as [number, number, number, number];
  const octal = (n: number) => `0${n.toString(8)}`;
  const forms = [
    `${a}.${b}.${c}.${d}`,
    String(ip),
    `0${up ? "X" : "x"}${hex(ip, up)}`,
    `${octal(a)}.${octal(b)}.${octal(c)}.${octal(d)}`,
    `${a}.${b}.${(c << 8) | d}`,
    `${a}.${(b << 16) | (c << 8) | d}`,
    `0x${hex(a, up)}.${b}.0x${hex(c, up)}.${d}`,
    `${a}.${b}.${c}.${d}.`,
    `[::ffff:${a}.${b}.${c}.${d}]`,
    `[::ffff:${hex((a << 8) | b, up)}:${hex((c << 8) | d, up)}]`,
    `[0:0:0:0:0:${up ? "FFFF" : "ffff"}:${a}.${b}.${c}.${d}]`,
    `[0000:0000::ffff:${a}.${b}.${c}.${d}]`,
    `[64:ff9b::${a}.${b}.${c}.${d}]`,
    `[2002:${hex((a << 8) | b, up)}:${hex((c << 8) | d, up)}::1]`,
  ];
  return forms[pick % forms.length]!;
}

test("property: a private IPv4 address in any URL spelling is refused before any connection", () => {
  fc.assert(
    fc.property(privateV4, fc.nat(), fc.boolean(), (ip, pick, up) => {
      const url = new URL(`http://${v4Forms(ip, pick, up)}:8080/x`);
      return hostRefusal(url.hostname) !== undefined;
    }),
    { numRuns: 3000 },
  );
});

test("property: a public IPv4 address in any URL spelling is let through (the guard is exact, not overbroad)", () => {
  fc.assert(
    fc.property(anyV4.filter((ip) => !inSpec(ip)), fc.nat(), fc.boolean(), (ip, pick, up) => {
      const form = v4Forms(ip, pick, up);
      return hostRefusal(new URL(`http://${form}/`).hostname) === undefined;
    }),
    { numRuns: 2000 },
  );
});

/** IPv6 blocks that are this PC or a private network, as [first 16 bytes' prefix bits]. */
const PRIVATE_V6: { prefix: number[]; len: number }[] = [
  { prefix: [0xfc], len: 7 }, // unique-local
  { prefix: [0xfe, 0x80], len: 10 }, // link-local
  { prefix: [0xfe, 0xc0], len: 10 }, // site-local
  { prefix: [0xff], len: 8 }, // multicast
];

/** Every textual form of 16 bytes: full, each "::" compression of a zero run, upper case, leading zeros, a dotted tail. */
function v6Text(b: number[], style: number, up: boolean): string {
  const g = Array.from({ length: 8 }, (_, i) => (b[2 * i]! << 8) | b[2 * i + 1]!);
  const h = (n: number) => (style & 4 ? n.toString(16).padStart(4, "0") : n.toString(16));
  let groups = g.map(h);
  if (style & 8) groups = [...groups.slice(0, 6), `${b[12]}.${b[13]}.${b[14]}.${b[15]}`];
  let s = groups.join(":");
  if (style & 3) {
    // Compress the longest (or first) run of zero groups, when there is one of 2+.
    const n = style & 8 ? 6 : 8;
    let best = [-1, 0];
    for (let i = 0; i < n; ) {
      if (g[i] !== 0) {
        i++;
        continue;
      }
      let j = i;
      while (j < n && g[j] === 0) j++;
      if (j - i > best[1]! && (style & 2 || best[0] === -1)) best = [i, j - i];
      i = j;
    }
    if (best[0]! >= 0 && best[1]! >= 1) {
      const head = groups.slice(0, best[0]!).join(":");
      const tail = groups.slice(best[0]! + best[1]!).join(":");
      s = `${head}::${tail}`;
    }
  }
  return up ? s.toUpperCase() : s;
}

const v6Private = fc.constantFrom(...PRIVATE_V6).chain(({ prefix, len }) =>
  fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 16, maxLength: 16 }).map((r) => {
    const b = [...r];
    for (let bit = 0; bit < len; bit++) {
      const i = bit >> 3;
      const m = 0x80 >> (bit & 7);
      b[i] = (prefix[i]! & m) ? b[i]! | m : b[i]! & ~m;
    }
    return b;
  }),
);

test("property: a private IPv6 address in any spelling (and with a zone id) is refused", () => {
  fc.assert(
    fc.property(v6Private, fc.integer({ min: 0, max: 15 }), fc.boolean(), (b, style, up) => {
      const text = v6Text(b, style, up);
      if (!net.isIPv6(text)) return true; // a style that doesn't apply (no zero run to compress)
      if (privateAddress(text) === undefined) return false;
      if (privateAddress(`${text}%12`) === undefined) return false;
      return hostRefusal(new URL(`http://[${text}]/`).hostname) !== undefined;
    }),
    { numRuns: 3000 },
  );
});

test("property: IPv6 parsing round-trips: every spelling of the same 16 bytes gets the same verdict", () => {
  const anyV6 = fc.array(fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 255 })), { minLength: 16, maxLength: 16 });
  fc.assert(
    fc.property(anyV6, fc.integer({ min: 0, max: 15 }), fc.integer({ min: 0, max: 15 }), fc.boolean(), (b, s1, s2, up) => {
      const t1 = v6Text(b, s1, up);
      const t2 = v6Text(b, s2, !up);
      if (!net.isIPv6(t1) || !net.isIPv6(t2)) return true;
      return privateAddress(t1) === privateAddress(t2) && privateAddress(t1) === privateAddress(new URL(`http://[${t1}]/`).hostname);
    }),
    { numRuns: 3000 },
  );
});

test("property: every IPv4 address embedded in IPv6 (mapped, compatible, NAT64, 6to4) gets the IPv4 verdict", () => {
  fc.assert(
    fc.property(anyV4, fc.constantFrom("mapped", "compat", "nat64", "6to4"), (ip, kind) => {
      const [a, b, c, d] = bytes(ip) as [number, number, number, number];
      const hi = ((a << 8) | b).toString(16);
      const lo = ((c << 8) | d).toString(16);
      const text = kind === "mapped" ? `::ffff:${hi}:${lo}` : kind === "compat" ? `::${hi}:${lo}` : kind === "nat64" ? `64:ff9b::${hi}:${lo}` : `2002:${hi}:${lo}::`;
      const want = v4Private([a, b, c, d]) !== undefined;
      // ::0.0.0.x is "::" or "::1" (unroutable / loopback), refused either way.
      return (privateAddress(text) !== undefined) === (want || (kind === "compat" && ip < 2));
    }),
    { numRuns: 4000 },
  );
});

test("property: totality: privateAddress, privateName and hostRefusal never throw on any string", () => {
  const chars = fc.constantFrom(..."0123456789abcdefABCDEF:.%[]xX-_ /\@".split(""));
  fc.assert(
    fc.property(fc.oneof(fc.string(), fc.array(chars, { maxLength: 45 }).map((a) => a.join(""))), (s) => {
      privateName(s);
      hostRefusal(s);
      privateAddress(s);
      return true;
    }),
    { numRuns: 5000 },
  );
});

test("property: local names (localhost, *.local, single labels, *.home.arpa …) are refused in any case, with or without a trailing dot", () => {
  const label = fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,10}[a-z0-9])?$/);
  const suffix = fc.constantFrom("localhost", "local", "internal", "lan", "home", "home.arpa", "localdomain", "corp", "intranet", "private");
  fc.assert(
    fc.property(fc.array(label, { minLength: 1, maxLength: 3 }), suffix, fc.boolean(), fc.boolean(), (labels, suf, dot, up) => {
      let h = [...labels, suf].join(".") + (dot ? "." : "");
      if (up) h = h.toUpperCase();
      // A label like "xn--0" is broken punycode: no URL can be made with it, so nothing is ever fetched there.
      let parsed: string | undefined;
      try {
        parsed = new URL(`http://${h}/`).hostname;
      } catch {
        parsed = undefined;
      }
      return hostRefusal(h) !== undefined && (parsed === undefined || hostRefusal(parsed) !== undefined);
    }),
    { numRuns: 2000 },
  );
  fc.assert(fc.property(label, (l) => hostRefusal(l) !== undefined), { numRuns: 500 });
});

test("property: a DNS name that resolves to any private address is refused by privateDestination, whatever else it resolves to", async () => {
  const saved = guardDeps.lookup;
  try {
    await fc.assert(
      fc.asyncProperty(privateV4, fc.array(anyV4.filter((x) => !inSpec(x)), { maxLength: 3 }), fc.nat(), async (bad, good, at) => {
        const addrs = good.map((x) => ({ address: bytes(x).join("."), family: 4 }));
        addrs.splice(at % (addrs.length + 1), 0, { address: bytes(bad).join("."), family: 4 });
        guardDeps.lookup = async () => addrs;
        return (await privateDestination(new URL("https://rebind.example.com/"))) !== undefined;
      }),
      { numRuns: 500 },
    );
  } finally {
    guardDeps.lookup = saved;
  }
});
