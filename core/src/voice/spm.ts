/**
 * Minimal SentencePiece encoder (pure TypeScript, no native deps) for building keyword-spotter
 * keywords from the assistant's name.
 *
 * Reads a sentencepiece `ModelProto` (the kws model's `bpe.model`) straight from its protobuf bytes:
 *   ModelProto { repeated SentencePiece pieces = 1; TrainerSpec trainer_spec = 2; NormalizerSpec normalizer_spec = 3; }
 *   SentencePiece { string piece = 1; float score = 2; Type type = 3 (NORMAL=1 UNKNOWN=2 CONTROL=3 USER_DEFINED=4 UNUSED=5 BYTE=6); }
 *   TrainerSpec { ModelType model_type = 3 (UNIGRAM=1 BPE=2 WORD=3 CHAR=4); }
 *   NormalizerSpec { bool add_dummy_prefix = 3; bool remove_extra_whitespaces = 4; }
 *
 * Despite its file name, the gigaspeech kws `bpe.model` is a UNIGRAM model: segmentation is the
 * Viterbi path that maximises the sum of piece log-probabilities. BPE models are supported too
 * (greedy highest-score merges, as sentencepiece's bpe_model.cc does).
 *
 * Normalisation is the subset that matters for names: NFKC, whitespace collapsing, the "▁" dummy
 * prefix. Verified against the Python `sentencepiece` package (see test/voice-wake.test.ts).
 */
import fs from "node:fs";
import { wakeLatin } from "@jarvis/protocol";

export const SPACE = "▁"; // ▁

export interface SpmPiece {
  piece: string;
  score: number;
  type: number;
}

export interface SpmModel {
  pieces: SpmPiece[];
  modelType: "unigram" | "bpe" | "word" | "char";
  addDummyPrefix: boolean;
  removeExtraWhitespaces: boolean;
}

// ───────────────────────────── protobuf ─────────────────────────────

class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array, readonly end = buf.length) {}
  done(): boolean {
    return this.pos >= this.end;
  }
  varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (this.pos >= this.end) throw new Error("spm: truncated varint");
      const b = this.buf[this.pos++];
      // Values above 2^53 never occur in the fields we read (lengths, enums, tags).
      result += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return result;
      shift += 7;
      if (shift > 63) throw new Error("spm: bad varint");
    }
  }
  bytes(): Uint8Array {
    const n = this.varint();
    if (this.pos + n > this.end) throw new Error("spm: truncated field");
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  float(): number {
    if (this.pos + 4 > this.end) throw new Error("spm: truncated float");
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4).getFloat32(0, true);
    this.pos += 4;
    return v;
  }
  skip(wire: number): void {
    switch (wire) {
      case 0:
        this.varint();
        return;
      case 1:
        this.pos += 8;
        return;
      case 2:
        this.bytes();
        return;
      case 5:
        this.pos += 4;
        return;
      default:
        throw new Error(`spm: unsupported wire type ${wire}`);
    }
  }
}

/** Iterate (field, wireType, reader) over one message. */
function* fields(buf: Uint8Array): Generator<[number, number, Reader]> {
  const r = new Reader(buf);
  while (!r.done()) {
    const tag = r.varint();
    yield [Math.floor(tag / 8), tag & 7, r];
  }
}

const utf8 = new TextDecoder("utf-8");

/** Parse a serialized sentencepiece ModelProto. */
export function parseSpmModel(buf: Uint8Array): SpmModel {
  const pieces: SpmPiece[] = [];
  let modelType: SpmModel["modelType"] = "unigram";
  let addDummyPrefix = true;
  let removeExtraWhitespaces = true;
  for (const [f, w, r] of fields(buf)) {
    if (f === 1 && w === 2) {
      const p: SpmPiece = { piece: "", score: 0, type: 1 };
      for (const [pf, pw, pr] of fields(r.bytes())) {
        if (pf === 1 && pw === 2) p.piece = utf8.decode(pr.bytes());
        else if (pf === 2 && pw === 5) p.score = pr.float();
        else if (pf === 3 && pw === 0) p.type = pr.varint();
        else pr.skip(pw);
      }
      pieces.push(p);
    } else if (f === 2 && w === 2) {
      for (const [tf, tw, tr] of fields(r.bytes())) {
        if (tf === 3 && tw === 0) modelType = (["unigram", "unigram", "bpe", "word", "char"] as const)[tr.varint()] ?? "unigram";
        else tr.skip(tw);
      }
    } else if (f === 3 && w === 2) {
      for (const [nf, nw, nr] of fields(r.bytes())) {
        if (nf === 3 && nw === 0) addDummyPrefix = nr.varint() !== 0;
        else if (nf === 4 && nw === 0) removeExtraWhitespaces = nr.varint() !== 0;
        else nr.skip(nw);
      }
    } else r.skip(w);
  }
  if (!pieces.length) throw new Error("spm: model has no pieces");
  return { pieces, modelType, addDummyPrefix, removeExtraWhitespaces };
}

// ───────────────────────────── encoder ─────────────────────────────

const NORMAL = 1;
const UNKNOWN = 2;
const USER_DEFINED = 4;
/** sentencepiece's unigram unknown penalty (unigram_model.cc kUnkPenalty). */
const UNK_PENALTY = 10;

export class SpmEncoder {
  readonly model: SpmModel;
  private readonly score = new Map<string, number>();
  private readonly maxLen: number;
  private readonly minScore: number;
  readonly unk: string;

  constructor(model: SpmModel) {
    this.model = model;
    let maxLen = 1;
    let minScore = Infinity;
    let unk = "<unk>";
    for (const p of model.pieces) {
      if (p.type === UNKNOWN) unk = p.piece;
      if (p.type !== NORMAL && p.type !== USER_DEFINED) continue;
      // Control-like user-defined symbols ("<blk>", "<sos/eos>") never match plain names; skip them.
      if (p.type === USER_DEFINED && /^<.*>$/.test(p.piece)) continue;
      this.score.set(p.piece, p.score);
      maxLen = Math.max(maxLen, [...p.piece].length);
      if (p.type === NORMAL) minScore = Math.min(minScore, p.score);
    }
    this.maxLen = maxLen;
    this.minScore = Number.isFinite(minScore) ? minScore : 0;
    this.unk = unk;
  }

  static fromFile(file: string): SpmEncoder {
    return new SpmEncoder(parseSpmModel(fs.readFileSync(file)));
  }

  has(piece: string): boolean {
    return this.score.has(piece);
  }

  /** NFKC + whitespace handling + "▁" for spaces and the dummy prefix. */
  normalize(text: string): string {
    let t = text.normalize("NFKC");
    if (this.model.removeExtraWhitespaces) t = t.trim().replace(/\s+/g, " ");
    if (!t) return "";
    if (this.model.addDummyPrefix) t = " " + t;
    return t.replace(/ /g, SPACE);
  }

  /** Text → pieces. */
  encode(text: string): string[] {
    const s = [...this.normalize(text)];
    if (!s.length) return [];
    return this.model.modelType === "bpe" ? this.encodeBpe(s) : this.encodeUnigram(s);
  }

  /** Viterbi over all vocabulary pieces (unknown single characters get minScore - 10). */
  private encodeUnigram(chars: string[]): string[] {
    const n = chars.length;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const from = new Int32Array(n + 1).fill(-1);
    const piece: string[] = new Array(n + 1);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      let matched = false;
      let sub = "";
      for (let len = 1; len <= this.maxLen && i + len <= n; len++) {
        sub += chars[i + len - 1];
        const sc = this.score.get(sub);
        if (sc === undefined) continue;
        if (len === 1) matched = true;
        const cand = best[i] + sc;
        // Strictly greater: the first (shortest) candidate wins ties, like sentencepiece.
        if (cand > best[i + len]) {
          best[i + len] = cand;
          from[i + len] = i;
          piece[i + len] = sub;
        }
      }
      if (!matched) {
        const cand = best[i] + this.minScore - UNK_PENALTY;
        if (cand > best[i + 1]) {
          best[i + 1] = cand;
          from[i + 1] = i;
          piece[i + 1] = chars[i];
        }
      }
    }
    const out: string[] = [];
    for (let e = n; e > 0; e = from[e]) out.push(this.score.has(piece[e]) ? piece[e] : this.unk);
    out.reverse();
    // sentencepiece merges consecutive unknowns into one <unk>.
    return out.filter((p, i) => !(p === this.unk && out[i - 1] === this.unk));
  }

  /** Repeatedly merge the adjacent pair whose concatenation has the highest score. */
  private encodeBpe(chars: string[]): string[] {
    const sym = [...chars];
    for (;;) {
      let bestI = -1;
      let bestScore = -Infinity;
      for (let i = 0; i + 1 < sym.length; i++) {
        const sc = this.score.get(sym[i] + sym[i + 1]);
        if (sc !== undefined && sc > bestScore) {
          bestScore = sc;
          bestI = i;
        }
      }
      if (bestI < 0) break;
      sym.splice(bestI, 2, sym[bestI] + sym[bestI + 1]);
    }
    return sym.map((p) => (this.score.has(p) ? p : this.unk));
  }
}

// ───────────────────────────── wake keywords ─────────────────────────────

/**
 * Assistant name → the uppercase letter string the gigaspeech spotter expects ("Zoë-May" → "ZOE MAY").
 * Diacritics are stripped, hyphens become spaces and anything but A–Z, apostrophes and spaces is dropped.
 * Returns "" when nothing usable remains.
 */
export function keywordText(name: string): string {
  return wakeLatin(name)
    .toUpperCase()
    .replace(/[-_.]/g, " ")
    .replace(/[^A-Z' ]/g, "")
    .replace(/'+/g, "'")
    .replace(/(^|\s)'+|'+(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** "HEY JARVIS" → "▁HE Y ▁JA R VI S" (space-joined pieces; "" when the text has unknown pieces). */
export function keywordTokens(enc: SpmEncoder, text: string): string {
  const pieces = enc.encode(text);
  if (!pieces.length || pieces.includes(enc.unk)) return "";
  return pieces.join(" ");
}
