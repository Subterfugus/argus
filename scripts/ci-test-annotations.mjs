// Turns a node:test JUnit report into GitHub Actions error annotations, so a failing CI run says which tests
// failed (and where) on the PR's Checks tab without opening the log.
//
//   node scripts/ci-test-annotations.mjs <junit.xml> [<path prefix for test files, e.g. core/>]
//
// GitHub shows at most 10 error annotations per step: the first lists every failing test by name, the rest are
// the first failures with their message and file:line. Prints nothing when the report has no failures.
import fs from "node:fs";

const [file, prefix = ""] = process.argv.slice(2);
if (!file) {
  console.error("usage: ci-test-annotations.mjs <junit.xml> [prefix]");
  process.exit(2);
}
if (!fs.existsSync(file)) {
  console.log(`::error title=Core tests::No test report at ${file}: the test run stopped before writing one.`);
  process.exit(0);
}

const xml = fs.readFileSync(file, "utf8");
const unxml = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, "&");
const escData = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escProp = (s) => escData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** @type {{ name: string, message: string, where: { path: string, line: string } | null }[]} */
const failures = [];
for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
  const body = m[2] ?? "";
  const failure = /<failure\b([^>]*)>([\s\S]*?)<\/failure>|<failure\b([^>]*)\/>/.exec(body);
  if (!failure) continue;
  const attrs = failure[1] ?? failure[3] ?? "";
  if (/type="subtestsFailed"/.test(attrs)) continue; // a parent that only failed because a child did
  const name = unxml(/\bname="([^"]*)"/.exec(m[1])?.[1] ?? "(unnamed test)");
  const detail = unxml(failure[2] ?? "").replace(/\\/g, "/");
  const message = unxml(/\bmessage="([^"]*)"/.exec(attrs)?.[1] ?? "").trim() || detail.trim().split("\n")[0] || "failed";
  const at = /(test\/[^\s:()]+\.test\.[mc]?[jt]s):(\d+)/.exec(detail);
  failures.push({ name, message, where: at ? { path: prefix + at[1], line: at[2] } : null });
}

if (failures.length === 0) process.exit(0);

const list = failures.map((f) => `- ${f.name}${f.where ? ` (${f.where.path}:${f.where.line})` : ""}`);
const shown = list.slice(0, 60).join("\n") + (list.length > 60 ? `\n…and ${list.length - 60} more` : "");
console.log(`::error title=${escProp(`${failures.length} test${failures.length === 1 ? "" : "s"} failed`)}::${escData(shown)}`);
for (const f of failures.slice(0, 9)) {
  const loc = f.where ? `file=${escProp(f.where.path)},line=${f.where.line},` : "";
  console.log(`::error ${loc}title=${escProp(f.name.slice(0, 200))}::${escData(f.message.slice(0, 2000))}`);
}
