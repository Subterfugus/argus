/**
 * Mail text: HTML bodies to plain text, the quoted history and signatures cut off, and a clean spoken form for
 * reading an email aloud (no headers, no links, no tracking noise). Also address parsing and the RFC 5322
 * message Gmail drafts are made from.
 */
import type { Addr, DraftSpec, MailMessage } from "./types.ts";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™", zwnj: "", zwj: "" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** HTML → readable text: block tags become line breaks, links keep their words, scripts/styles/hidden bits go. */
export function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title|noscript)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]+display\s*:\s*none[^>]*>[\s\S]*?<\/[a-z0-9]+>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6]|blockquote|table|section|article|ul|ol)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n• ")
    .replace(/<img[^>]*>/gi, "")
    .replace(/<[^>]+>/g, "");
  s = decodeEntities(s).replace(/[​-‍⁠﻿͏­]/g, "");
  return tidy(s);
}

function tidy(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t ]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const QUOTE_HEAD = [
  /^On .{4,120}(wrote|écrit|schrieb|escribió):?\s*$/i,
  /^-{2,}\s*Original Message\s*-{2,}/i,
  /^-{2,}\s*Forwarded message\s*-{2,}/i,
  /^_{8,}\s*$/,
  /^From: .+$/,
  /^Sent from my (iPhone|iPad|Android|Samsung|Galaxy|mobile)/i,
  /^Get Outlook for (iOS|Android)/i,
];

/** The new part of a message: the quoted history ("On … wrote:", "> …", Outlook's "From:" block) and a "-- "
 *  signature cut off. Keeps the whole text when cutting would leave nothing. */
export function newPart(text: string): string {
  const lines = tidy(text).split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l === "--" || l === "-- ") break;
    if (QUOTE_HEAD.some((r) => r.test(l))) {
      // "From:" only counts as a quote header when "Sent:"/"Date:" follow (Outlook), not in the middle of a sentence.
      if (/^From: /.test(l) && !/^(Sent|Date|To):/.test(lines[i + 1] ?? "")) {
        out.push(l);
        continue;
      }
      break;
    }
    if (l.startsWith(">")) continue;
    out.push(l);
  }
  const kept = out.join("\n").trim();
  return kept || tidy(text);
}

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()"']+/gi;

/**
 * What to say when an email is read aloud: who it's from and what it's about, then the new part of the body with
 * links, addresses in angle brackets, tracking footers ("unsubscribe", "view in browser") and decoration gone.
 * Long bodies stop at `maxChars` at a sentence end, saying so.
 */
export function spokenEmail(m: Pick<MailMessage, "from" | "subject" | "text">, maxChars = 1500): string {
  const who = m.from.name?.trim() || m.from.email;
  let body = newPart(m.text)
    .replace(/\[(?:image|cid):[^\]]*\]/gi, "")
    .replace(/<[^>\s]+@[^>\s]+>/g, "")
    .replace(/\[([^\]]+)\]\((?:https?:)?[^)]+\)/g, "$1")
    .replace(URL_RE, "")
    .replace(/\(\s*\)|\[\s*\]|<\s*>/g, "")
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l) => !/^(unsubscribe|view (this|it) in (your )?browser|manage (your )?preferences|update your preferences|privacy policy|you('re| are) receiving this|this email was sent to|to stop receiving|click here)\b/i.test(l))
    .filter((l) => /[\p{L}\p{N}]/u.test(l))
    .join("\n")
    .replace(/[*_#~|=]{2,}/g, "")
    .replace(/\n+/g, "\n")
    .trim();
  let cut = false;
  if (body.length > maxChars) {
    const head = body.slice(0, maxChars);
    const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "), head.lastIndexOf("\n"));
    body = (end > maxChars * 0.5 ? head.slice(0, end + 1) : head).trim();
    cut = true;
  }
  const subject = m.subject.trim().replace(/^((re|fwd?|aw|wg):\s*)+/i, "");
  const lead = `Email from ${who}${subject ? `, about ${subject}` : ""}.`;
  return `${lead}\n${body || "It has no text."}${cut ? "\nThat's the start of it; there's more." : ""}`;
}

/** "Alex Doe <alex@example.com>, sam@example.com" → addresses. */
export function parseAddrs(s: string | undefined | null): Addr[] {
  if (!s) return [];
  const out: Addr[] = [];
  // Split on commas outside quotes and angle brackets.
  let cur = "";
  let q = false;
  let a = false;
  for (const ch of s) {
    if (ch === '"') q = !q;
    else if (ch === "<") a = true;
    else if (ch === ">") a = false;
    if (ch === "," && !q && !a) {
      out.push(...one(cur));
      cur = "";
    } else cur += ch;
  }
  out.push(...one(cur));
  return out;
  function one(p: string): Addr[] {
    const t = p.trim();
    if (!t) return [];
    const m = /^(.*?)<([^>]+)>\s*$/.exec(t);
    if (m) {
      const name = m[1].trim().replace(/^"|"$/g, "").trim();
      return [{ ...(name ? { name } : {}), email: m[2].trim() }];
    }
    return /@/.test(t) ? [{ email: t.replace(/^mailto:/i, "") }] : [];
  }
}

export const fmtAddr = (a: Addr) => (a.name ? `${a.name} <${a.email}>` : a.email);
const sameAddr = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Who a reply goes to: Reply-To or From; reply-all adds the other To/Cc addresses, never the owner's own. */
export function replyRecipients(base: MailMessage, me: string, all: boolean): { to: Addr[]; cc: Addr[] } {
  const fromMe = sameAddr(base.from.email, me);
  const to = fromMe ? base.to : base.replyTo.length ? base.replyTo : [base.from];
  if (!all) return { to: dedupe(to, me, []), cc: [] };
  const toList = dedupe(to, me, []);
  const cc = dedupe([...(fromMe ? [] : base.to), ...base.cc], me, toList);
  return { to: toList, cc };
}

function dedupe(list: Addr[], me: string, already: Addr[]): Addr[] {
  const seen = new Set(already.map((a) => a.email.toLowerCase()));
  const out: Addr[] = [];
  for (const a of list) {
    const k = a.email.toLowerCase();
    if (sameAddr(k, me) || seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  return out;
}

export function replySubject(subject: string, kind: "reply" | "forward"): string {
  const s = subject.trim();
  if (kind === "reply") return /^re:/i.test(s) ? s : `Re: ${s}`;
  return /^(fwd?|fw):/i.test(s) ? s : `Fwd: ${s}`;
}

/** A header value with non-ASCII text encoded (RFC 2047). */
function hdr(v: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = v.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}
const addrHdr = (list: Addr[]) => list.map((a) => (a.name ? `${hdr(`"${a.name.replace(/"/g, "")}"`)} <${a.email}>` : a.email)).join(", ");

/** The quoted original under a reply or forward. */
export function quoted(base: MailMessage, kind: "reply" | "forward", zone?: string): string {
  const when = new Date(base.date).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", ...(zone ? { timeZone: zone } : {}) });
  if (kind === "forward")
    return `---------- Forwarded message ---------\nFrom: ${fmtAddr(base.from)}\nDate: ${when}\nSubject: ${base.subject}\nTo: ${base.to.map(fmtAddr).join(", ")}\n\n${base.text}`;
  return `On ${when}, ${fmtAddr(base.from)} wrote:\n${base.text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n")}`;
}

/** The RFC 5322 message (UTF-8 text, base64 body) for a Gmail draft. */
export function buildMime(spec: { from?: string; to: Addr[]; cc: Addr[]; bcc: Addr[]; subject: string; text: string; inReplyTo?: string; references?: string }): string {
  const lines = [
    ...(spec.from ? [`From: ${spec.from}`] : []),
    `To: ${addrHdr(spec.to)}`,
    ...(spec.cc.length ? [`Cc: ${addrHdr(spec.cc)}`] : []),
    ...(spec.bcc.length ? [`Bcc: ${addrHdr(spec.bcc)}`] : []),
    `Subject: ${hdr(spec.subject)}`,
    ...(spec.inReplyTo ? [`In-Reply-To: ${spec.inReplyTo}`, `References: ${[spec.references, spec.inReplyTo].filter(Boolean).join(" ")}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    (Buffer.from(spec.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").match(/.{1,76}/g) ?? []).join("\r\n"),
  ];
  return lines.join("\r\n");
}

/** A draft spec's final text and headers (shared by both providers where they build the message themselves). */
export function draftParts(spec: DraftSpec, me: string, zone?: string): { to: Addr[]; cc: Addr[]; bcc: Addr[]; subject: string; text: string } {
  const base = spec.base;
  if ((spec.kind === "reply" || spec.kind === "replyAll") && base) {
    const r = replyRecipients(base, me, spec.kind === "replyAll");
    return { to: spec.to?.length ? spec.to : r.to, cc: spec.cc ?? r.cc, bcc: spec.bcc ?? [], subject: spec.subject?.trim() || replySubject(base.subject, "reply"), text: `${spec.body.trim()}\n\n${quoted(base, "reply", zone)}` };
  }
  if (spec.kind === "forward" && base) return { to: spec.to ?? [], cc: spec.cc ?? [], bcc: spec.bcc ?? [], subject: spec.subject?.trim() || replySubject(base.subject, "forward"), text: `${spec.body.trim()}\n\n${quoted(base, "forward", zone)}` };
  return { to: spec.to ?? [], cc: spec.cc ?? [], bcc: spec.bcc ?? [], subject: spec.subject?.trim() ?? "", text: spec.body.trim() };
}

/** The new text of a draft body, without the quoted original under it. */
export function draftNewText(body: string): string {
  const i = body.search(/\n\s*(On .{4,120} wrote:|-{5,} Forwarded message|-{2,}\s*Original Message|From: .+\n(Sent|Date):)/);
  return (i > 0 ? body.slice(0, i) : body).trim();
}
