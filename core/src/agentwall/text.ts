/**
 * Agent wall text helpers: mask secrets, cut long lines, tidy command output. Everything shown on the wall goes
 * through clip() or maskSecrets(), because agents' commands and outputs can carry keys and tokens.
 */

/** Key/token shapes to hide. Each keeps a short readable prefix so the line still makes sense. */
const SECRET_PATTERNS: [RegExp, string][] = [
  // Private key blocks (one line of one; the body lines are long base64 and get caught below).
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "-----BEGIN PRIVATE KEY----- ••••"],
  // Provider keys: Anthropic, OpenAI, GitHub, Slack, Google, AWS, Stripe, npm, Hugging Face, GitLab, SendGrid.
  [/\b(sk-ant-[a-z0-9]{2,6}-)[A-Za-z0-9_-]{12,}/g, "$1••••"],
  [/\b((?:sk|rk|pk)[-_](?:live|test|proj|svcacct)?[-_]?)[A-Za-z0-9_-]{16,}/g, "$1••••"],
  [/\b(gh[pousr]_)[A-Za-z0-9]{20,}/g, "$1••••"],
  [/\b(github_pat_)[A-Za-z0-9_]{20,}/g, "$1••••"],
  [/\b(xox[abposr]-)[A-Za-z0-9-]{10,}/g, "$1••••"],
  [/\b(AIza)[0-9A-Za-z_-]{30,}/g, "$1••••"],
  [/\b((?:AKIA|ASIA)[0-9A-Z]{4})[0-9A-Z]{12}\b/g, "$1••••"],
  [/\b(npm_)[A-Za-z0-9]{30,}/g, "$1••••"],
  [/\b(hf_)[A-Za-z0-9]{30,}/g, "$1••••"],
  [/\b(glpat-)[A-Za-z0-9_-]{16,}/g, "$1••••"],
  [/\b(SG\.)[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, "$1••••"],
  // JSON Web Tokens.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "eyJ••••"],
  // Authorization headers.
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 ••••"],
  // Credentials in URLs (https://user:pass@host).
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]{3,}@/gi, "$1••••@"],
];

/** key = value / "key": "value" for names that sound secret. The value must look like one (8+ chars with a
 *  digit, or quoted), so code such as `token: string` or `password = read()` stays readable. */
const SECRET_ASSIGN =
  /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|secret|passw(?:or)?d|passphrase|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|token)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(["']?)([^\s"',;()]{8,})/gi;

/** Long random-looking runs (40+ chars mixing upper case, lower case and digits): keys without a known prefix.
 *  Git hashes, paths and long identifiers don't mix all three enough to count. */
const OPAQUE = /[A-Za-z0-9+_=-]{40,}/g;
function looksRandom(t: string): boolean {
  if (/^[0-9a-f]+$/i.test(t)) return false;
  let up = 0;
  let low = 0;
  let dig = 0;
  for (const ch of t) {
    if (ch >= "A" && ch <= "Z") up++;
    else if (ch >= "a" && ch <= "z") low++;
    else if (ch >= "0" && ch <= "9") dig++;
  }
  const n = t.length;
  return up / n >= 0.12 && low / n >= 0.12 && dig / n >= 0.08;
}

export function maskSecrets(s: string): string {
  if (!s) return s;
  let out = s;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  out = out.replace(SECRET_ASSIGN, (m, key: string, quote: string, value: string) => (quote || /\d/.test(value) ? `${key}${quote}••••` : m));
  return out.replace(OPAQUE, (m) => (looksRandom(m) ? "••••" : m));
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

/** One display line: no control characters, tabs as two spaces, cut to `max` chars, secrets masked. */
export function clip(s: string, max = 200): string {
  let t = stripAnsi(String(s ?? "").replace(/\r$/, "")).replace(/\t/g, "  ");
  if (t.length > max) t = `${t.slice(0, max - 1)}…`;
  return maskSecrets(t);
}

/** A one-line summary of free text (a prompt, a reply): first non-empty line, whitespace folded, cut. */
export function oneLine(s: string, max = 140): string {
  const first = String(s ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("<"));
  if (!first) return "";
  return clip(first.replace(/\s+/g, " ").replace(/[*_`#>]+/g, "").trim(), max);
}

/** The last `n` non-empty lines of command output, each clipped. */
export function tailLines(text: string, n = 14, width = 200): string[] {
  const lines = String(text ?? "").split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  // Progress bars rewrite a line with \r: keep what was last on screen.
  return lines.slice(-n).map((l) => clip(l.includes("\r") ? l.slice(l.lastIndexOf("\r") + 1) : l, width));
}

/** A path as shown on a tile: relative to the checkout when inside it, forward slashes. */
export function displayPath(file: string, cwd?: string): string {
  let p = String(file ?? "").replace(/\\/g, "/");
  const root = cwd?.replace(/\\/g, "/").replace(/\/+$/, "");
  if (root && p.toLowerCase().startsWith(`${root.toLowerCase()}/`)) p = p.slice(root.length + 1);
  return clip(p, 160);
}
