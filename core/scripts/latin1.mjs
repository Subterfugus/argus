// Keeps the bundle's source text within Latin-1 so V8 holds it as a one-byte string.
//
// V8 keeps every script's source in the heap for as long as the script lives (lazy compilation and
// Function.prototype.toString need it). A single character above U+00FF anywhere in core.mjs makes the whole
// 13.6 M-character source a two-byte string: 26 MB of heap instead of 13 (measured 2026-12-08, a heap snapshot of
// an idle throwaway core). esbuild already escapes strings, templates and identifiers; what's left is comments
// ("→", "…", "—"), regular expression literals and String.raw templates. This pass:
//   - comments: each such character becomes "?" (one per UTF-16 unit, so the source map's columns stay right);
//   - regular expression literals: the character becomes \uXXXX (\u{…} under the u or v flag; a surrogate pair
//     otherwise), which every RegExp reads as the same character;
//   - anything else (a String.raw template) is left alone and named in a warning: write it as \uXXXX in the source.
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** @param {string} src @returns {{ text: string, comments: number, regex: number, left: { line: number, ch: string }[] }} */
export function toLatin1(src) {
  if (!/[^\u0000-ÿ]/.test(src)) return { text: src, comments: 0, regex: 0, left: [] };
  const ts = require("typescript");
  const sf = ts.createSourceFile("core.mjs", src, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  /** @type {[number, number, "regex" | "comment"][]} */
  const spans = [];
  const seenComment = new Set();
  const addComments = (list) => {
    for (const c of list ?? []) {
      if (seenComment.has(c.pos)) continue;
      seenComment.add(c.pos);
      spans.push([c.pos, c.end, "comment"]);
    }
  };
  // Minification can join thousands of expressions into one deep binary tree.
  // Visit it iteratively. The spans are sorted by source position after traversal.
  const pending = [sf];
  const enqueue = (node) => { pending.push(node); };
  while (pending.length) {
    const n = pending.pop();
    addComments(ts.getLeadingCommentRanges(src, n.pos));
    addComments(ts.getTrailingCommentRanges(src, n.end));
    if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) spans.push([n.getStart(sf), n.end, "regex"]);
    ts.forEachChild(n, enqueue);
  }
  addComments(ts.getLeadingCommentRanges(src, sf.endOfFileToken.pos));
  spans.sort((a, b) => a[0] - b[0]);

  const out = [];
  let last = 0;
  let j = 0;
  let comments = 0;
  let regex = 0;
  const left = [];
  for (let i = 0; i < src.length; i++) {
    const unit = src.charCodeAt(i);
    if (unit <= 0xff) continue;
    while (j < spans.length && spans[j][1] <= i) j++;
    const span = spans[j] && spans[j][0] <= i ? spans[j] : null;
    const cp = src.codePointAt(i);
    const width = cp > 0xffff ? 2 : 1;
    if (span?.[2] === "comment") {
      out.push(src.slice(last, i), "?".repeat(width));
      comments++;
    } else if (span?.[2] === "regex") {
      // An escaped literal ("\→") becomes the escape on its own; an even run of backslashes is left as it is.
      let k = i;
      while (k > last && src[k - 1] === "\\") k--;
      const escaped = (i - k) % 2 === 1;
      const flags = src.slice(src.lastIndexOf("/", span[1] - 1) + 1, span[1]);
      const unicode = /[uv]/.test(flags);
      const hex = (n) => n.toString(16).toUpperCase().padStart(4, "0");
      const esc =
        width === 1 ? `\\u${hex(unit)}` : unicode ? `\\u{${cp.toString(16).toUpperCase()}}` : `\\u${hex(unit)}\\u${hex(src.charCodeAt(i + 1))}`;
      out.push(src.slice(last, escaped ? i - 1 : i), esc);
      regex++;
    } else {
      left.push({ line: sf.getLineAndCharacterOfPosition(i).line + 1, ch: String.fromCodePoint(cp) });
      i += width - 1;
      continue;
    }
    i += width - 1;
    last = i + 1;
  }
  out.push(src.slice(last));
  return { text: out.join(""), comments, regex, left };
}

/** Rewrites a bundle in place and says what it did. */
export function latin1File(file) {
  const r = toLatin1(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, r.text);
  if (r.left.length) {
    const where = r.left.slice(0, 8).map((x) => `${x.line} ${JSON.stringify(x.ch)}`).join(", ");
    console.warn(
      `WARNING: ${r.left.length} character(s) above U+00FF left in ${file} (lines ${where}). V8 then keeps the whole source as a two-byte string (+13 MB of heap): write them as \\uXXXX in the source.`,
    );
  }
  return r;
}
