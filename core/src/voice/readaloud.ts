/**
 * Read-aloud: "read me this article / document / email / my notifications". Long text is cleaned for listening
 * (no menus, footers, link noise; tables and code are described, not spelled out), split into paragraphs and
 * sentences, and spoken on this PC's speakers through the normal speech pipeline, a sentence or two ahead of
 * where the speakers are, so pausing wastes almost nothing.
 *
 * Voice controls while it reads (after the wake word, or talking over it with voice.talkOver): pause, resume,
 * stop, skip / next paragraph, go back, faster, slower. "Summarize the rest" goes to the model, which reads the
 * rest with read_aloud_control.
 *
 * Before something long it says how long it is, and over LARGE_CHARS it doesn't start until the user agrees,
 * saying how much of the month's free Google voice characters it uses (core/src/voice/google.ts: Argus stops
 * using Google at MONTHLY_CAP, so it never costs money; past that the Windows voice reads).
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { Logger } from "../util/log.ts";
import type { GoogleVoiceStatus } from "@jarvis/protocol";
import type { SpeechStream } from "./types.ts";
import { SentenceChunker } from "./text.ts";
import { extractReadable } from "../tools/web/html.ts";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";

/** Over this many characters, ask before reading (and say what it uses of the month's voice allowance). */
export const LARGE_CHARS = 20_000;
/** Longest text read in one go. */
export const MAX_CHARS = 300_000;
/** About how many characters a minute at speech rate 1 (≈ 150 words a minute). */
const CHARS_PER_MIN = 900;
/** A paused reading is forgotten after this long. */
const PAUSED_TTL_MS = 30 * 60_000;

// ───────────────────────────── cleaning ─────────────────────────────

export type ReadKind = "article" | "document" | "email" | "notifications" | "text";

const JUNK_LINE =
  /^(share( this( article| story| post)?)?|tweet|pin it|email|print|subscribe( now)?|sign (up|in)|log ?in|register|advertisement|sponsored( content)?|related( articles| stories| posts)?|more from .{0,40}|read more|continue reading|recommended( for you)?|most (read|popular)|trending( now)?|cookie.*|we use cookies.*|accept( all)?( cookies)?|skip to (main )?content|back to top|follow us.*|copyright.*|©.*|all rights reserved.*|privacy( policy)?|terms (of (use|service)|and conditions)|contact us|about us|newsletter.*|download (the|our) app.*|image( credit)?:.*|photo( credit)?:.*|getty images|(view|show) comments|comments?( \(\d+\))?|loading…?|menu|search|home)[.!:]*$/i;
const MAIL_FOOTER = /^(unsubscribe|manage (your )?(preferences|subscription)|view (this|it)( e-?mail)? in (your|a) browser|you('| a)re receiving this|this (e-?mail|message) (was sent|is intended)|to stop receiving|sent from my (iphone|ipad|android|phone|samsung|pixel).*|get outlook for .*)/i;

/** A table in HTML → a one-line description the reader says instead. */
function describeHtmlTables(html: string): string {
  const strip = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  return html
    .replace(/<table\b[\s\S]*?<\/table>/gi, (t) => {
      const rows = t.match(/<tr\b/gi)?.length ?? 0;
      const first = t.match(/<tr\b[\s\S]*?<\/tr>/i)?.[0] ?? "";
      const cols = [...first.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((m) => strip(m[1]!)).filter(Boolean);
      return `<p>⟦table|${rows}|${cols.slice(0, 6).join("¦")}⟧</p>`;
    })
    .replace(/<pre\b[\s\S]*?<\/pre>/gi, (p) => {
      const lines = strip(p.replace(/<br\s*\/?>/gi, "\n")).length ? p.split(/\n|<br\s*\/?>/i).filter((l) => l.replace(/<[^>]+>/g, "").trim()).length : 0;
      return `<p>⟦code|${Math.max(1, lines)}⟧</p>`;
    });
}

function listJoin(xs: string[]): string {
  if (xs.length <= 1) return xs.join("");
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

function markerText(m: string): string {
  const [kind, a, b] = m.split("|");
  if (kind === "table") {
    const rows = Number(a) || 0;
    const cols = (b ?? "").split("¦").filter(Boolean);
    return `There's a table here${rows ? ` with ${rows} row${rows === 1 ? "" : "s"}` : ""}${cols.length ? `, with columns ${listJoin(cols)}` : ""}. I'll skip over it.`;
  }
  if (kind === "code") {
    const n = Number(a) || 1;
    return `There's a block of code here, ${n} line${n === 1 ? "" : "s"} long. I'll skip over it.`;
  }
  return "";
}

/** Inline noise: links, bare URLs, footnote marks, markdown emphasis. */
function cleanInline(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
    .replace(/\[([^\]]+)\]\((?:https?:|mailto:|\/|#)[^)]*\)/g, "$1") // markdown links → their text
    .replace(/<https?:[^>]+>/g, " ")
    .replace(/\(?\bhttps?:\/\/\S+\)?/g, " ")
    .replace(/\bwww\.[a-z0-9-]+\.[a-z.]{2,}\S*/gi, " ")
    .replace(/\[(\d{1,3}|[a-z]|citation needed|edit|note \d+)\]/gi, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|\s)[*_](\S[^*_]*\S)[*_](?=\s|[.,;:!?]|$)/g, "$1$2")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Text → paragraphs ready to be spoken. Headings become their own short paragraph, list items each a sentence,
 * markdown tables and fenced or indented code are described, emails lose quoted replies, signatures and footers.
 */
export function cleanForReading(raw: string, kind: ReadKind = "text"): string[] {
  let text = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/ /g, " ");
  if (kind === "email") {
    // Everything from the quoted reply on: "On Tue, 3 Nov … wrote:", "-----Original Message-----", "From: … Sent: …".
    const cut = text.search(/^(On .{4,200}wrote:\s*$|-{2,}\s*Original Message\s*-{2,}|_{10,}|From: .+\n(Sent|Date): )/im);
    if (cut > 0) text = text.slice(0, cut);
    const sig = text.search(/^-- ?$/m);
    if (sig > 0) text = text.slice(0, sig);
    text = text
      .split("\n")
      .filter((l) => !/^\s*>/.test(l))
      .join("\n");
  }
  const lines = text.split("\n");
  const paras: string[] = [];
  let cur: string[] = [];
  const flush = () => {
    const p = cleanInline(cur.join(" "));
    cur = [];
    if (p && /[\p{L}\p{N}]/u.test(p)) paras.push(p);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const t = line.trim();
    // Fenced code.
    if (/^(```|~~~)/.test(t)) {
      flush();
      let n = 0;
      for (i++; i < lines.length && !/^(```|~~~)/.test(lines[i]!.trim()); i++) n++;
      paras.push(markerText(`code|${n}`));
      continue;
    }
    // Markdown table: a row of pipes followed by a |---| separator.
    if (/^\|?.+\|.+\|?$/.test(t) && i + 1 < lines.length && /^\|?\s*:?-{3,}/.test(lines[i + 1]!.trim())) {
      flush();
      const cols = t.replace(/^\||\|$/g, "").split("|").map((c) => cleanInline(c)).filter(Boolean);
      let rows = 0;
      for (i += 2; i < lines.length && /\|/.test(lines[i]!) && lines[i]!.trim(); i++) rows++;
      i--;
      paras.push(markerText(`table|${rows}|${cols.slice(0, 6).join("¦")}`));
      continue;
    }
    const marker = t.match(/^⟦(.+)⟧$/);
    if (marker) {
      flush();
      paras.push(markerText(marker[1]!));
      continue;
    }
    // Indented code (4 spaces / a tab) after a blank line, in plain text and markdown.
    if (/^( {4}|\t)\S/.test(line) && (i === 0 || !lines[i - 1]!.trim()) && kind !== "email") {
      flush();
      let n = 0;
      for (; i < lines.length && (/^( {4}|\t)/.test(lines[i]!) || !lines[i]!.trim()); i++) if (lines[i]!.trim()) n++;
      i--;
      paras.push(markerText(`code|${n}`));
      continue;
    }
    if (!t) {
      flush();
      continue;
    }
    if (JUNK_LINE.test(t) || MAIL_FOOTER.test(t)) continue;
    // A line that's only links or a URL.
    if (!cleanInline(t).replace(/[^\p{L}\p{N}]/gu, "")) continue;
    const heading = t.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      flush();
      const h = cleanInline(heading[1]!);
      if (h) paras.push(/[.!?:]$/.test(h) ? h : `${h}.`);
      continue;
    }
    const item = t.match(/^([-*•·]|\d{1,3}[.)])\s+(.+)$/);
    if (item) {
      const it = cleanInline(item[2]!);
      if (it) cur.push(/[.!?:;]$/.test(it) ? it : `${it}.`);
      continue;
    }
    // HTML-extracted text and notifications put each block on its own line: each line is a paragraph there.
    if (kind === "article" || kind === "notifications") {
      cur.push(t);
      flush();
      continue;
    }
    cur.push(t);
  }
  flush();
  // Short junk the line test missed (lone words from a page's chrome) between real paragraphs.
  return paras.filter((p, i) => p.length >= 3 && !(p.split(" ").length <= 2 && !/[.!?]$/.test(p) && i > 0 && i < paras.length - 1));
}

/** A web page → title and paragraphs, with its tables and code described. */
export function readableFromHtml(html: string): { title: string; paragraphs: string[] } {
  const r = extractReadable(describeHtmlTables(html));
  return { title: r.title, paragraphs: cleanForReading(r.text, "article") };
}

/** Paragraph → sentences (a sentence or two per chunk, as the voice pipeline speaks them). */
export function sentencesOf(paragraph: string): string[] {
  const c = new SentenceChunker({ maxSentences: 1, firstLong: 220 });
  return [...c.push(paragraph), ...c.flush()].map((s) => s.trim()).filter(Boolean);
}

export function readingMinutes(chars: number, speed = 1): number {
  return chars / (CHARS_PER_MIN * Math.max(0.5, Math.min(2, speed)));
}

export function lengthPhrase(chars: number, speed = 1): string {
  const m = readingMinutes(chars, speed);
  if (m < 1) return "under a minute";
  if (m < 1.5) return "about a minute";
  if (m < 60) return `about ${Math.round(m)} minutes`;
  const h = Math.floor(m / 60);
  const r = Math.round((m - h * 60) / 5) * 5;
  return `about ${h} hour${h > 1 ? "s" : ""}${r ? ` ${r} minutes` : ""}`;
}

// ───────────────────────────── the reader ─────────────────────────────

export type ReadAction = "pause" | "resume" | "stop" | "next" | "back" | "faster" | "slower";

export interface ReadAloudStatus {
  active: boolean;
  title?: string;
  state?: "reading" | "paused";
  paragraph?: number;
  paragraphs?: number;
  speed?: number;
}

/** A speech stream on this PC's speakers (SpeechImpl), with the bookkeeping the reader adds. */
export interface ReadStream extends SpeechStream {
  pushChunks(chunks: string[]): void;
  positionMs(): number;
  readonly timeline: readonly { startMs: number; text: string }[];
  isActive(): boolean;
  /** Which [paragraph, sentence] each pushed chunk is. */
  feed?: [number, number][];
}

export interface ReadAloudDeps {
  log: Logger;
  /** A speech stream on this PC's speakers, or null when the voice can't speak here. */
  speech(speed: number): ReadStream | null;
  defaultSpeed(): number;
  /** The Google voice's month, or null when it isn't what speaks here. */
  google(): GoogleVoiceStatus | null;
  /** The voice is listening/thinking for a command: back to idle once a control was handled. */
  endTurn(): void;
  onChange?(s: ReadAloudStatus): void;
}

interface Session {
  title: string;
  paras: string[][];
  p: number;
  s: number;
  speed: number;
  state: "reading" | "paused";
  pausedAt: number;
  stream: ReadStream | null;
  gen: number;
}

export class ReadAloud {
  private cur: Session | null = null;
  private gen = 0;
  constructor(private readonly d: ReadAloudDeps) {}

  status(): ReadAloudStatus {
    const c = this.live();
    if (!c) return { active: false };
    return { active: true, title: c.title, state: c.state, paragraph: c.p + 1, paragraphs: c.paras.length, speed: c.speed };
  }

  private live(): Session | null {
    const c = this.cur;
    if (c && c.state === "paused" && Date.now() - c.pausedAt > PAUSED_TTL_MS) this.cur = null;
    return this.cur;
  }

  private changed(): void {
    try {
      this.d.onChange?.(this.status());
    } catch {}
  }

  /**
   * Check what reading this would take. `needsConfirm` when it's large and not yet agreed to; `message` is for the
   * model either way.
   */
  plan(paragraphs: string[], title: string, confirmed: boolean): { chars: number; needsConfirm: boolean; message: string } {
    const chars = paragraphs.reduce((n, p) => n + p.length, 0);
    const speed = this.d.defaultSpeed();
    const g = this.d.google();
    const len = `${chars.toLocaleString("en-US")} characters, ${lengthPhrase(chars, speed)} to read`;
    let allowance = "";
    if (g) {
      const left = Math.max(0, g.cap - g.chars);
      allowance =
        chars <= left
          ? ` It uses ${chars.toLocaleString("en-US")} of the ${left.toLocaleString("en-US")} free Google voice characters left this month (${Math.max(1, Math.round((chars / g.cap) * 100))}% of the month's allowance; no charge).`
          : ` That's more than the ${left.toLocaleString("en-US")} free Google voice characters left this month: Argus reads the first part with the Google voice and the rest with the Windows voice (never charged).`;
    }
    if (chars > LARGE_CHARS && !confirmed)
      return { chars, needsConfirm: true, message: `Not started: "${title}" is ${len}.${allowance} Tell the user how long it is (and what it uses) and ask whether to read it; if they agree, call read_aloud again with confirmed: true.` };
    return { chars, needsConfirm: false, message: `Reading "${title}" aloud now: ${paragraphs.length} paragraph${paragraphs.length === 1 ? "" : "s"}, ${len}.${allowance} Don't repeat the text; reply in a few words at most (or nothing). The user can say pause, resume, stop, skip, go back, faster or slower.` };
  }

  /** Start reading (any reading in progress stops). Returns false when this PC can't speak. */
  start(title: string, paragraphs: string[], opts: { announce?: boolean } = {}): boolean {
    this.stopStream();
    const paras = paragraphs.map(sentencesOf).filter((x) => x.length);
    if (!paras.length) return false;
    const chars = paragraphs.reduce((n, p) => n + p.length, 0);
    const speed = this.d.defaultSpeed();
    // Before something longer than a minute or two, say how long it is.
    if (opts.announce !== false && readingMinutes(chars, speed) >= 1.5) paras.unshift([`${title ? `${title.slice(0, 120).replace(/[.!?]*$/, ".")} ` : ""}This is ${lengthPhrase(chars, speed)}.`]);
    this.cur = { title: title || "Untitled", paras, p: 0, s: 0, speed, state: "reading", pausedAt: 0, stream: null, gen: ++this.gen };
    this.d.log.info("read aloud: start", { paragraphs: paras.length, chars });
    const ok = this.play();
    this.changed();
    return ok;
  }

  /** The text not yet read (from the current paragraph on), for "summarize the rest". */
  rest(maxChars = 40_000): string {
    const c = this.live();
    if (!c) return "";
    const out: string[] = [];
    let n = 0;
    for (let i = c.p; i < c.paras.length && n < maxChars; i++) {
      const p = (i === c.p ? c.paras[i]!.slice(c.s) : c.paras[i]!).join(" ");
      out.push(p);
      n += p.length;
    }
    return out.join("\n\n").slice(0, maxChars);
  }

  /** A voice control. Returns a short answer for the model / log, or null when nothing is being read. */
  control(a: ReadAction): string | null {
    const c = this.live();
    if (!c) return null;
    switch (a) {
      case "pause":
        this.pause();
        return "Paused.";
      case "stop":
        this.stopStream();
        this.cur = null;
        this.changed();
        return "Stopped reading.";
      case "resume":
        c.state = "reading";
        this.play();
        this.changed();
        return "Reading again.";
      case "next":
        if (c.p + 1 >= c.paras.length) {
          this.stopStream();
          this.cur = null;
          this.changed();
          return "That was the last paragraph.";
        }
        c.p++;
        c.s = 0;
        c.state = "reading";
        this.play();
        this.changed();
        return `Paragraph ${c.p + 1} of ${c.paras.length}.`;
      case "back":
        // Within the first sentences of a paragraph, "back" means the one before; otherwise this one again.
        if (c.s <= 1 && c.p > 0) c.p--;
        c.s = 0;
        c.state = "reading";
        this.play();
        this.changed();
        return `Paragraph ${c.p + 1} of ${c.paras.length}.`;
      case "faster":
      case "slower": {
        const next = Math.round(Math.max(0.6, Math.min(1.8, c.speed + (a === "faster" ? 0.15 : -0.15))) * 100) / 100;
        c.speed = next;
        c.state = "reading";
        this.play();
        this.changed();
        return `Speed ${next}.`;
      }
    }
  }

  /** The user interrupted (wake word / talking over): stop where it is, ready to resume. */
  interrupted(): void {
    const c = this.cur;
    if (c && c.state === "reading") this.pause();
  }

  /**
   * A spoken command while something is being read (or is paused). True when it was a reading control and has
   * been handled; "summarize the rest" pauses and returns false so the request goes on to the model.
   */
  handleUtterance(text: string): boolean {
    const c = this.live();
    if (!c) return false;
    const t = text.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim().replace(/^(please |ok |okay |argus |jarvis )+/, "").replace(/( please| thanks| thank you)+$/, "");
    const a = parseReadCommand(t);
    if (!a) {
      if (/\b(summar|sum up|gist|tl ?dr|rest of (it|this|the))/.test(t)) this.interrupted();
      return false;
    }
    if (a === "resume" && c.state === "reading") return false; // "continue" with nothing paused: not ours
    this.d.log.info("read aloud: control", { action: a });
    this.control(a);
    try {
      this.d.endTurn();
    } catch {}
    return true;
  }

  private pause(): void {
    const c = this.cur;
    if (!c) return;
    this.syncPosition();
    this.stopStream();
    c.state = "paused";
    c.pausedAt = Date.now();
    this.changed();
  }

  /** Where the speakers are: the sentence being heard. */
  private syncPosition(): void {
    const c = this.cur;
    const st = c?.stream;
    if (!c || !st || !st.feed) return;
    const pos = st.positionMs();
    let heard = -1;
    for (let i = 0; i < st.timeline.length; i++) if (st.timeline[i]!.startMs <= pos) heard = i;
    const at = st.feed[Math.max(0, heard)];
    if (at) {
      c.p = at[0];
      c.s = at[1];
    }
  }

  private stopStream(): void {
    const c = this.cur;
    if (c?.stream) {
      const st = c.stream;
      c.stream = null;
      c.gen = ++this.gen;
      try {
        st.cancel();
      } catch {}
    }
  }

  /** Speak from the current position, feeding a sentence or two ahead of the speakers. */
  private play(): boolean {
    const c = this.cur;
    if (!c) return false;
    this.stopStream();
    const stream = this.d.speech(c.speed);
    if (!stream) {
      this.d.log.warn("read aloud: no voice on this PC");
      this.cur = null;
      return false;
    }
    stream.feed = [];
    c.stream = stream;
    const gen = (c.gen = ++this.gen);
    let p = c.p;
    let s = c.s;
    const feedOne = (): boolean => {
      while (p < c.paras.length && s >= c.paras[p]!.length) {
        p++;
        s = 0;
      }
      if (p >= c.paras.length) return false;
      const text = c.paras[p]![s]!;
      stream.feed!.push([p, s]);
      stream.pushChunks([text]);
      s++;
      return true;
    };
    feedOne();
    feedOne();
    const tick = setInterval(() => {
      if (gen !== c.gen || this.cur !== c) {
        clearInterval(tick);
        return;
      }
      if (!stream.isActive()) {
        // Finished (or cancelled from outside, e.g. Esc): done unless it was paused.
        clearInterval(tick);
        if (c.state === "reading" && this.cur === c) {
          this.d.log.info("read aloud: done");
          this.cur = null;
          this.changed();
        }
        return;
      }
      const pos = stream.positionMs();
      let heard = -1;
      for (let i = 0; i < stream.timeline.length; i++) if (stream.timeline[i]!.startMs <= pos) heard = i;
      if (heard >= 0) {
        const at = stream.feed![heard]!;
        if (at && (at[0] !== c.p || at[1] !== c.s)) {
          const newPara = at[0] !== c.p;
          c.p = at[0];
          c.s = at[1];
          if (newPara) this.changed();
        }
      }
      // Keep about two sentences written ahead of the one being heard.
      while (stream.feed!.length - Math.max(0, heard) < 3 && feedOne()) {}
      if (p >= c.paras.length) void stream.end();
    }, 150);
    tick.unref?.();
    return true;
  }
}

/** "pause", "keep going", "skip this", "a bit faster" → the reading control, or null. */
export function parseReadCommand(t: string): ReadAction | null {
  if (/^(pause|pause (it|that|reading|for a (sec|second|moment|minute))|hold on|hang on|wait|wait a (sec|second|moment|minute)|one (sec|second|moment))$/.test(t)) return "pause";
  if (/^(resume|continue|keep going|go on|carry on|keep reading|continue reading|resume reading|go ahead|unpause|play)$/.test(t)) return "resume";
  if (/^(stop|stop (it|that|reading|now)|that's enough|enough|stop reading (it|that|this)?|cancel( reading)?|quit)$/.test(t)) return "stop";
  if (/^(skip|skip (it|this|that|ahead|forward)|skip (this |the |a )?(paragraph|section|part)|next( one| paragraph| section| part)?|move on|go (forward|ahead)( a paragraph)?)$/.test(t)) return "next";
  if (/^((go )?back|back up|go back (a|one) (paragraph|bit)|previous( paragraph| section| part)?|rewind|repeat (that|this) (paragraph|part|section)|read (that|this) (paragraph|part) again)$/.test(t)) return "back";
  if (/^((a (bit|little) )?(faster|quicker)|speed (it )?up|read faster|go faster)$/.test(t)) return "faster";
  if (/^((a (bit|little) )?slower|slow (it )?down|read slower|go slower)$/.test(t)) return "slower";
  return null;
}

// ───────────────────────────── tools ─────────────────────────────

export interface ReadAloudToolDeps {
  reader: ReadAloud;
  /** Can this PC's speakers speak right now? */
  canSpeak(): boolean;
  /** Fetch a public web page's HTML (core's guarded fetch: refuses this PC and the home network). */
  fetchHtml(url: string, signal: AbortSignal): Promise<{ html: string; url: string }>;
  /** Read a local file as text (documents converted); throws ToolError for refused paths. */
  readFile(p: string): Promise<{ name: string; text: string; html?: boolean }>;
}

export function readAloudTools(d: ReadAloudToolDeps): ToolDef[] {
  const readAloud = defineTool<{ text?: string; url?: string; path?: string; title?: string; kind?: ReadKind; confirmed?: boolean }>({
    name: "read_aloud",
    description:
      "Read something long aloud on the PC's speakers, word for word (cleaned for listening): an article (url), a document (path), or any text you have (text + title: an email, notifications, a note). Use when the user says \"read me …\". It says how long it is first; over 20k characters it asks you to confirm with the user. Don't also read the text out yourself.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "A web page to read." },
        path: { type: "string", description: "A file on this PC (txt, md, html, pdf, docx…)." },
        text: { type: "string", description: "The text itself (from another tool's result)." },
        title: { type: "string" },
        kind: { type: "string", enum: ["article", "document", "email", "notifications", "text"], description: "Helps cleaning: email drops quoted replies and footers." },
        confirmed: { type: "boolean", description: "The user agreed to a long reading." },
      },
    },
    risk: "safe",
    label: (a) => `Reading ${a.title ? `"${String(a.title).slice(0, 40)}"` : a.url ? "the page" : a.path ? path.basename(String(a.path)) : "it"} aloud`,
    timeoutMs: 40_000,
    async run(a, ctx) {
      if (!d.canSpeak()) throw new ToolError("This PC's voice can't speak right now (no voice set up), so I can't read aloud here.");
      let title = String(a.title ?? "").trim();
      let paragraphs: string[];
      let kind: ReadKind = a.kind ?? "text";
      if (a.url) {
        const r = await d.fetchHtml(String(a.url), ctx.signal);
        const page = readableFromHtml(r.html);
        title ||= page.title;
        paragraphs = page.paragraphs;
      } else if (a.path) {
        const f = await d.readFile(String(a.path));
        title ||= f.name;
        if (f.html) {
          const page = readableFromHtml(f.text);
          paragraphs = page.paragraphs;
        } else {
          if (kind === "text") kind = /\.(eml|msg)$/i.test(f.name) ? "email" : "document";
          paragraphs = cleanForReading(f.text, kind);
        }
      } else if (typeof a.text === "string" && a.text.trim()) {
        paragraphs = cleanForReading(a.text, kind);
      } else throw new ToolError("Give a url, a path or the text to read.");
      if (!paragraphs.length) throw new ToolError("There's nothing readable in it (it may be empty, or need a browser to show).");
      let total = 0;
      const kept: string[] = [];
      for (const p of paragraphs) {
        if (total + p.length > MAX_CHARS) break;
        kept.push(p);
        total += p.length;
      }
      const plan = d.reader.plan(kept, title || "it", a.confirmed === true);
      if (plan.needsConfirm) return plan.message;
      if (!d.reader.start(title, kept)) throw new ToolError("This PC's voice can't speak right now, so I can't read aloud here.");
      return plan.message + (kept.length < paragraphs.length ? " (It's very long: only the first part is read.)" : "");
    },
  });
  const control = defineTool<{ action: ReadAction | "status" | "rest" }>({
    name: "read_aloud_control",
    description:
      "Control the reading in progress: pause, resume, stop, next/back (a paragraph), faster/slower, status, or rest (returns the text not yet read, e.g. to summarize the rest; reading pauses).",
    parameters: {
      type: "object",
      properties: { action: { type: "string", enum: ["pause", "resume", "stop", "next", "back", "faster", "slower", "status", "rest"] } },
      required: ["action"],
    },
    risk: "safe",
    label: (a) => (a.action === "rest" ? "Getting the rest of the reading" : "Controlling the reading"),
    async run(a) {
      const st = d.reader.status();
      if (!st.active) return "Nothing is being read aloud.";
      if (a.action === "status") return `${st.state === "paused" ? "Paused" : "Reading"} "${st.title}": paragraph ${st.paragraph} of ${st.paragraphs}, speed ${st.speed}.`;
      if (a.action === "rest") {
        d.reader.interrupted();
        const rest = d.reader.rest();
        return { text: `The rest of "${st.title}" (reading paused; resume with action resume, or stop):\n\n${rest}`, untrusted: "text being read aloud" };
      }
      return d.reader.control(a.action) ?? "Nothing is being read aloud.";
    },
  });
  return [readAloud, control] as ToolDef[];
}

/** For read_aloud's path: a local file, through the file tools' path rules. */
export async function readLocalFile(p: string, resolve: (p: string) => string, check: (p: string) => void, extract: (name: string, buf: Buffer) => Promise<string>): Promise<{ name: string; text: string; html?: boolean }> {
  const full = resolve(p);
  check(full);
  const st = await fsp.stat(full).catch(() => null);
  if (!st || !st.isFile()) throw new ToolError(`No file at ${full}.`);
  if (st.size > 30 * 1024 * 1024) throw new ToolError("That file is too big to read aloud.");
  const buf = await fsp.readFile(full);
  const name = path.basename(full);
  if (/\.html?$/i.test(name)) return { name, text: buf.toString("utf8"), html: true };
  return { name, text: await extract(name, buf) };
}
