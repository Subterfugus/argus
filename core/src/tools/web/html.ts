/**
 * Dependency-free HTML helpers: entity decoding, a forgiving tokenizer + tree builder, readable-text extraction,
 * and the DuckDuckGo HTML results parser.
 */

// ───────────────────────────── entities ─────────────────────────────

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "", shy: "",
  ndash: "–", mdash: "—", minus: "−", hellip: "…", bull: "•", middot: "·", prime: "′", Prime: "″",
  lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„", laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›",
  copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷", frac12: "½", frac14: "¼", frac34: "¾",
  sup1: "¹", sup2: "²", sup3: "³", micro: "µ", para: "¶", sect: "§", cent: "¢", pound: "£", euro: "€", yen: "¥", curren: "¤",
  iexcl: "¡", iquest: "¿", ordf: "ª", ordm: "º", not: "¬", macr: "¯", acute: "´", cedil: "¸", uml: "¨", dagger: "†", Dagger: "‡",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", rArr: "⇒", lArr: "⇐", hArr: "⇔", le: "≤", ge: "≥", ne: "≠", asymp: "≈",
  infin: "∞", sum: "∑", prod: "∏", radic: "√", part: "∂", int: "∫", isin: "∈", cap: "∩", cup: "∪", empty: "∅", nabla: "∇", forall: "∀", exist: "∃",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ",
  nu: "ν", xi: "ξ", omicron: "ο", pi: "π", rho: "ρ", sigma: "σ", sigmaf: "ς", tau: "τ", upsilon: "υ", phi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Alpha: "Α", Beta: "Β", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  Agrave: "À", Aacute: "Á", Acirc: "Â", Atilde: "Ã", Auml: "Ä", Aring: "Å", AElig: "Æ", Ccedil: "Ç", Egrave: "È", Eacute: "É", Ecirc: "Ê", Euml: "Ë",
  Igrave: "Ì", Iacute: "Í", Icirc: "Î", Iuml: "Ï", ETH: "Ð", Ntilde: "Ñ", Ograve: "Ò", Oacute: "Ó", Ocirc: "Ô", Otilde: "Õ", Ouml: "Ö", Oslash: "Ø",
  Ugrave: "Ù", Uacute: "Ú", Ucirc: "Û", Uuml: "Ü", Yacute: "Ý", THORN: "Þ", szlig: "ß",
  agrave: "à", aacute: "á", acirc: "â", atilde: "ã", auml: "ä", aring: "å", aelig: "æ", ccedil: "ç", egrave: "è", eacute: "é", ecirc: "ê", euml: "ë",
  igrave: "ì", iacute: "í", icirc: "î", iuml: "ï", eth: "ð", ntilde: "ñ", ograve: "ò", oacute: "ó", ocirc: "ô", otilde: "õ", ouml: "ö", oslash: "ø",
  ugrave: "ù", uacute: "ú", ucirc: "û", uuml: "ü", yacute: "ý", thorn: "þ", yuml: "ÿ", OElig: "Œ", oelig: "œ", Scaron: "Š", scaron: "š", Yuml: "Ÿ",
  fnof: "ƒ", circ: "ˆ", tilde: "˜", lrm: "", rlm: "", star: "☆", check: "✓", hearts: "♥", spades: "♠", clubs: "♣", diams: "♦", loz: "◊",
};

const CP1252: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x2c6, 0x89: 0x2030, 0x8a: 0x160,
  0x8b: 0x2039, 0x8c: 0x152, 0x8e: 0x17d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x2dc, 0x99: 0x2122, 0x9a: 0x161, 0x9b: 0x203a, 0x9c: 0x153, 0x9e: 0x17e, 0x9f: 0x178,
};

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});?/g, (m, body: string) => {
    if (body[0] === "#") {
      let cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (CP1252[cp]) cp = CP1252[cp];
      if (!cp || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "�";
      return String.fromCodePoint(cp);
    }
    const v = NAMED[body];
    if (v !== undefined) return v;
    // no-semicolon legacy forms like "&ampfoo" are rare; leave unknown entities untouched
    return m;
  });
}

// ───────────────────────────── tokenizer & tree ─────────────────────────────

export interface HNode {
  tag: string; // "#text" for text, "#root" for root
  attrs: Record<string, string>;
  children: HNode[];
  text?: string;
  parent?: HNode;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "keygen", "command"]);
const RAW = new Set(["script", "style", "textarea", "title", "noscript", "template", "xmp", "iframe", "noembed", "noframes", "svg", "math"]);
// Opening one of these implicitly closes an open element of the listed tags.
const AUTO_CLOSE: Record<string, string[]> = {
  p: ["p"],
  li: ["li"],
  dt: ["dt", "dd"],
  dd: ["dt", "dd"],
  tr: ["tr", "td", "th"],
  td: ["td", "th"],
  th: ["td", "th"],
  option: ["option"],
  thead: ["tbody", "tfoot"],
  tbody: ["thead", "tbody"],
  tfoot: ["thead", "tbody"],
};
const P_CLOSERS = new Set(["div", "ul", "ol", "table", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "blockquote", "section", "article", "header", "footer", "nav", "aside", "main", "form", "figure", "hr", "dl"]);

function parseAttrs(s: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const k = m[1].toLowerCase();
    if (k in attrs) continue;
    attrs[k] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

/** Build a forgiving DOM-ish tree from HTML. Raw-text elements (script/style/svg/…) keep their content as a single text child. */
export function parseHtml(html: string): HNode {
  const root: HNode = { tag: "#root", attrs: {}, children: [] };
  let cur = root;
  const n = html.length;
  let i = 0;
  const pushText = (t: string) => {
    if (!t) return;
    cur.children.push({ tag: "#text", attrs: {}, children: [], text: t, parent: cur });
  };
  const close = (tag: string): boolean => {
    for (let x: HNode | undefined = cur; x && x !== root; x = x.parent) {
      if (x.tag === tag) {
        cur = x.parent ?? root;
        return true;
      }
    }
    return false;
  };
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(html.slice(lt, lt + 4096));
    if (!m) {
      pushText("<");
      i = lt + 1;
      continue;
    }
    i = lt + m[0].length;
    const tag = m[2].toLowerCase();
    if (m[1]) {
      close(tag);
      continue;
    }
    const attrs = parseAttrs(m[3]);
    const selfClosing = /\/\s*$/.test(m[3]);
    const closes = AUTO_CLOSE[tag];
    if (closes) {
      // only close within the nearest list/table container
      for (let x: HNode | undefined = cur; x && x !== root; x = x.parent) {
        if (closes.includes(x.tag)) {
          cur = x.parent ?? root;
          break;
        }
        if (["ul", "ol", "table", "dl", "select", "div", "body"].includes(x.tag)) break;
      }
    }
    if (P_CLOSERS.has(tag) && cur.tag === "p") cur = cur.parent ?? root;
    const node: HNode = { tag, attrs, children: [], parent: cur };
    cur.children.push(node);
    if (VOID.has(tag) || selfClosing) continue;
    if (RAW.has(tag)) {
      const endRe = new RegExp(`</${tag}\\s*>`, "i");
      const rest = html.slice(i);
      const em = endRe.exec(rest);
      const content = em ? rest.slice(0, em.index) : rest;
      node.children.push({ tag: "#text", attrs: {}, children: [], text: content, parent: node });
      i = em ? i + em.index + em[0].length : n;
      continue;
    }
    cur = node;
  }
  return root;
}

export function findAll(node: HNode, pred: (n: HNode) => boolean, out: HNode[] = []): HNode[] {
  for (const c of node.children) {
    if (c.tag === "#text") continue;
    if (pred(c)) out.push(c);
    findAll(c, pred, out);
  }
  return out;
}

export function textContent(node: HNode): string {
  if (node.tag === "#text") return node.text ?? "";
  let s = "";
  for (const c of node.children) s += textContent(c);
  return s;
}

// ───────────────────────────── readable text ─────────────────────────────

const DROP = new Set([
  "script", "style", "noscript", "template", "svg", "math", "iframe", "canvas", "video", "audio", "object", "embed", "nav", "header", "footer", "aside",
  "form", "button", "select", "input", "textarea", "label", "dialog", "menu", "head", "title", "meta", "link", "picture", "figure-x",
]);
const BLOCK = new Set([
  "p", "div", "section", "article", "main", "blockquote", "pre", "ul", "ol", "dl", "dt", "dd", "table", "thead", "tbody", "tfoot", "tr",
  "figure", "figcaption", "address", "details", "summary", "hr", "center", "body", "html", "caption",
]);
const JUNK_CLASS = /(^|[\s_-])(nav|navbar|menu|breadcrumbs?|cookie|consent|banner|share|social|sidebar|related|recommend|newsletter|subscribe|advert|ads?|promo|popup|modal|footer|header|comments?|editsection|skip-link|visually-hidden|sr-only)([\s_-]|$)/i;

function isDropped(n: HNode): boolean {
  if (DROP.has(n.tag)) return true;
  const a = n.attrs;
  if ("hidden" in a || a["aria-hidden"] === "true") return true;
  const role = a.role;
  if (role && /^(navigation|banner|contentinfo|complementary|search|dialog|alert|menu|menubar|toolbar)$/.test(role)) return true;
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.style ?? "")) return true;
  const cls = `${a.class ?? ""} ${a.id ?? ""}`;
  if (cls.trim() && JUNK_CLASS.test(cls) && !/(^|\s)(article|content|post|entry|main|story)/i.test(cls)) return true;
  return false;
}

/** Render a node tree to readable lines: headings as "# …", list items as "- …", table rows with " | ". */
export function renderText(node: HNode): string {
  const out: string[] = [];
  let line = "";
  // Adjacent links with no whitespace between them (nav rows, tag lists) would otherwise glue together.
  let gapAfterLink = false;
  const WORD_END = /[\p{L}\p{N})]$/u;
  const WORD_START = /^[\p{L}\p{N}(]/u;
  const flush = () => {
    const t = line.replace(/[ \t ]+/g, " ").trim();
    if (t) out.push(t);
    line = "";
  };
  const walk = (n: HNode, pre: boolean) => {
    if (n.tag === "#text") {
      const t = decodeEntities(n.text ?? "");
      if (pre) {
        const parts = t.split("\n");
        parts.forEach((p, k) => {
          if (k > 0) {
            out.push(line.replace(/\s+$/, ""));
            line = "";
          }
          line += p;
        });
      } else {
        const norm = t.replace(/\s+/g, " ");
        if (gapAfterLink && norm && WORD_START.test(norm) && WORD_END.test(line)) line += " ";
        if (norm) gapAfterLink = false;
        line += norm;
      }
      return;
    }
    if (n !== node && isDropped(n)) return;
    const tag = n.tag;
    if (tag === "br") {
      flush();
      return;
    }
    if (tag === "img") {
      return;
    }
    if (tag === "a") {
      if (WORD_END.test(line)) line += " ";
      for (const c of n.children) walk(c, pre);
      gapAfterLink = true;
      return;
    }
    const heading = /^h([1-6])$/.exec(tag);
    if (heading) {
      flush();
      const t = textContent(n).replace(/\s+/g, " ").trim();
      if (t) out.push(`${"#".repeat(Math.min(3, Number(heading[1])))} ${decodeEntities(t)}`);
      return;
    }
    if (tag === "li") {
      flush();
      line = "- ";
      for (const c of n.children) walk(c, pre);
      if (line.trim() === "-") line = "";
      flush();
      return;
    }
    if (tag === "td" || tag === "th") {
      if (line.trim()) line += " | ";
      for (const c of n.children) walk(c, pre);
      return;
    }
    const block = BLOCK.has(tag);
    if (block) flush();
    const isPre = pre || tag === "pre";
    for (const c of n.children) walk(c, isPre);
    if (block) flush();
  };
  walk(node, false);
  flush();
  // collapse duplicates of consecutive identical lines and empty runs
  const res: string[] = [];
  for (const l of out) if (l !== res[res.length - 1]) res.push(l);
  return res.join("\n").trim();
}

export interface Readable {
  title: string;
  text: string;
  description?: string;
}

/** Extract the readable main content of an HTML page. Prefers <article>/<main>/[role=main]. */
export function extractReadable(html: string): Readable {
  const root = parseHtml(html);
  const titleNode = findAll(root, (n) => n.tag === "title")[0];
  const ogTitle = findAll(root, (n) => n.tag === "meta" && (n.attrs.property === "og:title" || n.attrs.name === "twitter:title"))[0]?.attrs.content;
  const desc = findAll(root, (n) => n.tag === "meta" && (n.attrs.name === "description" || n.attrs.property === "og:description"))[0]?.attrs.content;
  let title = decodeEntities(textContent(titleNode ?? { tag: "#root", attrs: {}, children: [] }).replace(/\s+/g, " ").trim());
  if (!title && ogTitle) title = ogTitle.trim();
  const body = findAll(root, (n) => n.tag === "body")[0] ?? root;
  // candidates: <article>, <main>, role=main, itemprop=articleBody
  const cands = findAll(body, (n) => n.tag === "article" || n.tag === "main" || n.attrs.role === "main" || n.attrs.itemprop === "articleBody");
  let best: HNode | null = null;
  let bestLen = 0;
  for (const c of cands) {
    const len = renderText(c).length;
    if (len > bestLen) {
      best = c;
      bestLen = len;
    }
  }
  let text = best && bestLen >= 200 ? renderText(best) : renderText(body);
  if (!text && best) text = renderText(best);
  return { title, text, description: desc?.trim() || undefined };
}

// ───────────────────────────── DuckDuckGo ─────────────────────────────

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** Turn DDG redirect links (//duckduckgo.com/l/?uddg=<encoded>&rut=…) into the real URL. */
export function decodeDdgUrl(href: string): string {
  let h = decodeEntities(href.trim());
  if (h.startsWith("//")) h = "https:" + h;
  try {
    const u = new URL(h, "https://duckduckgo.com");
    if (/duckduckgo\.com$/i.test(u.hostname) && u.pathname.startsWith("/l/")) {
      const real = u.searchParams.get("uddg");
      if (real) return real;
    }
    return u.toString();
  } catch {
    return h;
  }
}

export function isDdgAnomaly(html: string): boolean {
  return /anomaly-modal|class="anomaly|\/anomaly\.js|challenge-form|Unfortunately, bots use DuckDuckGo too/i.test(html);
}

/** Parse https://html.duckduckgo.com/html/ results (skipping ads). */
export function parseDdgHtml(html: string): SearchResult[] {
  const root = parseHtml(html);
  const blocks = findAll(root, (n) => n.tag === "div" && /(^|\s)result(\s|$)/.test(n.attrs.class ?? ""));
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const b of blocks) {
    const cls = b.attrs.class ?? "";
    if (/result--ad/.test(cls)) continue;
    const a = findAll(b, (n) => n.tag === "a" && /(^|\s)result__a(\s|$)/.test(n.attrs.class ?? ""))[0];
    if (!a || !a.attrs.href) continue;
    const url = decodeDdgUrl(a.attrs.href);
    if (/^https?:\/\/duckduckgo\.com\/y\.js/i.test(url) || /[?&]ad_provider=/.test(url)) continue;
    const sn = findAll(b, (n) => /(^|\s)result__snippet(\s|$)/.test(n.attrs.class ?? ""))[0];
    const clean = (s: string) => decodeEntities(s).replace(/\s+/g, " ").trim();
    const title = clean(textContent(a));
    if (!title || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url, snippet: sn ? clean(textContent(sn)) : "" });
  }
  return results;
}
