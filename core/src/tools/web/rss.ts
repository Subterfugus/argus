/**
 * Minimal RSS 2.0 / Atom parser for headlines.
 */
import { decodeEntities } from "./html.ts";

export interface FeedItem {
  title: string;
  link: string;
  source?: string;
  published?: number; // epoch ms
}

function unwrap(raw: string): string {
  // CDATA sections are literal; everything else is entity-encoded.
  let s = "";
  let i = 0;
  while (i < raw.length) {
    const c = raw.indexOf("<![CDATA[", i);
    if (c < 0) {
      s += decodeEntities(raw.slice(i));
      break;
    }
    s += decodeEntities(raw.slice(i, c));
    const end = raw.indexOf("]]>", c + 9);
    s += end < 0 ? raw.slice(c + 9) : raw.slice(c + 9, end);
    i = end < 0 ? raw.length : end + 3;
  }
  // Some feeds put (escaped) HTML in titles.
  return decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function child(block: string, name: string): { attrs: string; body: string } | null {
  const re = new RegExp(`<${name}(\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${name}\\s*>)`, "i");
  const m = re.exec(block);
  return m ? { attrs: m[1] ?? "", body: m[2] ?? "" } : null;
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? "") : undefined;
}

function parseDate(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const t = Date.parse(s.trim());
  return Number.isNaN(t) ? undefined : t;
}

export function parseFeed(xml: string): { title?: string; items: FeedItem[] } {
  const items: FeedItem[] = [];
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const itemRe = isAtom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi;
  const head = xml.slice(0, xml.search(isAtom ? /<entry[\s>]/i : /<item[\s>]/i) >>> 0);
  const feedTitleEl = child(head, "title");
  for (const m of xml.matchAll(itemRe)) {
    const b = m[0];
    const t = child(b, "title");
    if (!t) continue;
    let title = unwrap(t.body);
    let link = "";
    if (isAtom) {
      const links = [...b.matchAll(/<link(\s[^>]*)\/?>/gi)].map((x) => x[1]);
      const alt = links.find((l) => !/rel\s*=/.test(l) || /rel\s*=\s*["']alternate["']/i.test(l)) ?? links[0];
      link = alt ? (attr(alt, "href") ?? "") : "";
    } else {
      const l = child(b, "link");
      link = l ? unwrap(l.body) : "";
      if (!link) {
        const g = child(b, "guid");
        if (g && /^https?:/i.test(unwrap(g.body))) link = unwrap(g.body);
      }
    }
    const srcEl = child(b, "source");
    let source = srcEl ? unwrap(srcEl.body) || undefined : undefined;
    if (isAtom && srcEl) source = unwrap(child(srcEl.body, "title")?.body ?? "") || undefined;
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3)).trim();
    const published = parseDate(
      (child(b, "pubDate") ?? child(b, "published") ?? child(b, "updated") ?? child(b, "dc:date"))?.body?.replace(/<!\[CDATA\[|\]\]>/g, ""),
    );
    if (!title) continue;
    items.push({ title, link, source, published });
  }
  return { title: feedTitleEl ? unwrap(feedTitleEl.body) : undefined, items };
}

export function fmtAge(ms: number | undefined, now = Date.now()): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
