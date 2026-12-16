/**
 * A small line-at-a-time syntax highlighter for the agent wall's diffs. The desktop app ships no highlighter (chat
 * code blocks are plain), so this one lives in the wall's own chunk. It knows comments, strings, numbers, keywords,
 * types and calls for the languages agents usually touch; anything else is shown plain. Block comments and
 * multi-line strings carry over between the lines of one hunk through `state`.
 */

/**
 * The length of a regular expression literal starting at `i` (a "/"), or 0 when that slash is a division. It is a
 * literal where a value may start: at the start of the line, or after an operator, an opening bracket, a comma or a
 * word like `return`. It must close on the same line.
 */
function regexAt(text: string, i: number): number {
  const before = text.slice(0, i).trimEnd();
  const last = before[before.length - 1];
  if (last !== undefined && !"(,=:[!&|?{};+-*%<>~^".includes(last) && !/(^|[^\w$.])(return|typeof|case|in|of|do|else|void|yield|await)$/.test(before)) return 0;
  let inClass = false;
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j]!;
    if (c === "\\") j++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      if (j === i + 1) return 0;
      let end = j + 1;
      while (end < text.length && /[a-z]/.test(text[end]!)) end++;
      return end - i;
    }
  }
  return 0;
}

export type Tok = "kw" | "str" | "num" | "com" | "type" | "fn" | "tag" | "attr" | "plain";
export type Seg = [Tok, string];

interface Lang {
  kw: Set<string>;
  line: string[];
  block?: [string, string];
  quotes: string;
  /** Triple-quoted strings (Python, Kotlin, TOML). */
  triple?: boolean;
  /** `#` starts a comment only at a word boundary (shell, PowerShell, YAML). */
  hashComment?: boolean;
  /** Capitalised identifiers are types. */
  types?: boolean;
  markup?: boolean;
  /** `/…/flags` literals (JavaScript). Without this a quote inside one opens a string that never closes. */
  regex?: boolean;
}

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));
const JS = words(
  "abstract as async await break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let namespace new null of package private protected public readonly return satisfies set static super switch this throw true try type typeof undefined unique var void while with yield",
);
const RUST = words("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while Some None Ok Err");
const PY = words("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self");
const CLIKE = words(
  "abstract break case catch char class const continue default do double else enum extends false final finally float for fun func go goto if implements import int interface internal is long namespace new null object open override package private protected public return sealed short static struct super switch this throw throws true try typealias uint using val var void volatile when while val lateinit suspend data companion defer map chan select range nil let guard self Self",
);
const SH = words("if then else elif fi for while do done case esac in function return local export echo exit set unset true false");
const PS = words("if else elseif foreach for while do until switch function param return begin process end try catch finally throw break continue exit true false null");
const CSS = words("important inherit initial unset none auto");
const SQL = words("select from where and or not insert into values update set delete create table index view join left right inner outer on group by order having limit as distinct null is in like primary key");

const LANGS: Record<string, Lang> = {
  js: { kw: JS, line: ["//"], block: ["/*", "*/"], quotes: "'\"`", types: true, regex: true },
  rust: { kw: RUST, line: ["//"], block: ["/*", "*/"], quotes: '"', types: true },
  py: { kw: PY, line: ["#"], quotes: "'\"", triple: true, types: true },
  c: { kw: CLIKE, line: ["//"], block: ["/*", "*/"], quotes: "'\"`", triple: true, types: true },
  sh: { kw: SH, line: [], hashComment: true, quotes: "'\"" },
  ps: { kw: PS, line: [], hashComment: true, block: ["<#", "#>"], quotes: "'\"" },
  css: { kw: CSS, line: [], block: ["/*", "*/"], quotes: "'\"" },
  sql: { kw: SQL, line: ["--"], block: ["/*", "*/"], quotes: "'\"" },
  conf: { kw: words("true false null yes no on off"), line: [], hashComment: true, quotes: "'\"", triple: true },
  json: { kw: words("true false null"), line: [], quotes: '"' },
  markup: { kw: new Set(), line: [], block: ["<!--", "-->"], quotes: "'\"", markup: true },
};

const EXT: Record<string, string> = {
  ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", mts: "js", cts: "js", vue: "js", svelte: "js",
  rs: "rust",
  py: "py", pyw: "py",
  kt: "c", kts: "c", java: "c", c: "c", h: "c", cpp: "c", cc: "c", hpp: "c", cs: "c", go: "c", swift: "c", dart: "c", scala: "c", gradle: "c",
  sh: "sh", bash: "sh", zsh: "sh", nsh: "sh", nsi: "sh",
  ps1: "ps", psm1: "ps",
  css: "css", scss: "css", less: "css",
  sql: "sql",
  toml: "conf", yaml: "conf", yml: "conf", ini: "conf", properties: "conf", env: "conf",
  json: "json", jsonc: "json", jsonl: "json",
  html: "markup", htm: "markup", xml: "markup", svg: "markup",
};

export function langFor(file: string): string | null {
  const name = file.split("/").pop() ?? "";
  if (/^dockerfile$/i.test(name) || /^makefile$/i.test(name)) return "sh";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return EXT[ext] ?? null;
}

/** Carried between lines: inside a block comment, or a string that didn't close. */
export interface HlState {
  block?: string;
  str?: string;
}

const isIdStart = (c: string) => /[A-Za-z_$@]/.test(c);
const isId = (c: string) => /[\w$]/.test(c);

export function highlightLine(text: string, lang: string | null, state: HlState = {}): Seg[] {
  const L = lang ? LANGS[lang] : undefined;
  if (!L || text.length > 400) return [["plain", text]];
  const out: Seg[] = [];
  const push = (t: Tok, s: string) => {
    if (!s) return;
    const last = out[out.length - 1];
    if (last && last[0] === t) last[1] += s;
    else out.push([t, s]);
  };
  let i = 0;
  const n = text.length;
  // Continue a block comment or a string from the previous line.
  if (state.block) {
    const end = text.indexOf(state.block, i);
    if (end < 0) return [["com", text]];
    push("com", text.slice(0, end + state.block.length));
    i = end + state.block.length;
    state.block = undefined;
  } else if (state.str) {
    const end = text.indexOf(state.str, i);
    if (end < 0) return [["str", text]];
    push("str", text.slice(0, end + state.str.length));
    i = end + state.str.length;
    state.str = undefined;
  }
  while (i < n) {
    const c = text[i]!;
    const rest = text.slice(i);
    if (L.markup) {
      if (rest.startsWith("<!--")) {
        const end = text.indexOf("-->", i + 4);
        if (end < 0) {
          push("com", rest);
          state.block = "-->";
          break;
        }
        push("com", text.slice(i, end + 3));
        i = end + 3;
        continue;
      }
      const tag = rest.match(/^<\/?[A-Za-z][\w:.-]*/);
      if (tag) {
        push("tag", tag[0]);
        i += tag[0].length;
        continue;
      }
      const attr = rest.match(/^[A-Za-z_:][\w:.-]*(?==)/);
      if (attr) {
        push("attr", attr[0]);
        i += attr[0].length;
        continue;
      }
    }
    if (L.block && rest.startsWith(L.block[0])) {
      const end = text.indexOf(L.block[1], i + L.block[0].length);
      if (end < 0) {
        push("com", rest);
        state.block = L.block[1];
        break;
      }
      push("com", text.slice(i, end + L.block[1].length));
      i = end + L.block[1].length;
      continue;
    }
    if (L.line.some((p) => rest.startsWith(p)) || (L.hashComment && c === "#" && (i === 0 || /\s/.test(text[i - 1]!)))) {
      push("com", rest);
      break;
    }
    if (L.regex && c === "/") {
      const len = regexAt(text, i);
      if (len) {
        push("str", text.slice(i, i + len));
        i += len;
        continue;
      }
    }
    if (L.quotes.includes(c)) {
      const triple = L.triple && rest.startsWith(c.repeat(3)) ? c.repeat(3) : "";
      const q = triple || c;
      let j = i + q.length;
      while (j < n) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text.startsWith(q, j)) break;
        j++;
      }
      if (j >= n) {
        push("str", rest);
        if (triple || c === "`") state.str = q;
        break;
      }
      push("str", text.slice(i, j + q.length));
      i = j + q.length;
      continue;
    }
    if (/[0-9]/.test(c) && (i === 0 || !isId(text[i - 1]!))) {
      const m = rest.match(/^(0x[\da-fA-F_]+|\d[\d_]*(\.\d+)?([eE][+-]?\d+)?[a-zA-Z]*)/);
      if (m) {
        push("num", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isId(text[j]!)) j++;
      const w = text.slice(i, j);
      const bare = w.replace(/^[@$]/, "");
      if (L.kw.has(bare) || (lang === "sql" && L.kw.has(bare.toLowerCase()))) push("kw", w);
      else if (L.types && /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/.test(bare)) push("type", w);
      else if (text[j] === "(") push("fn", w);
      else push("plain", w);
      i = j;
      continue;
    }
    push("plain", c);
    i++;
  }
  return out;
}
