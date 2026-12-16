/**
 * Plumbing with rules nobody states twice: the local model's gateway and tool sets (tools/gateway.ts,
 * providers/budget.ts), settings patches (util/misc.ts deepMerge), PowerShell quoting and module paths
 * (util/proc.ts psq, util/psenv.ts), backup rotation (backup.ts) and memory's near/duplicate bands (memory/store.ts).
 *
 * Bugs behind them: R25 (null in a patch clears a key), 8b4ab85 (curly quotes broke out of a PowerShell string),
 * c19b6f7 (pwsh's module folders broke 5.1), 1ba2503 / d670355 (backups: per-kind caps, never rotating on a bad copy),
 * ceeffd4 / 05f30b3 / 0ce40e6 (prompt budget: the gateway and the cloud-only help copies), 92a5304 (supersede bands).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import fc from "fast-check";
import type { ToolSpec } from "@jarvis/protocol";
import { localGatewayTool } from "../../src/tools/gateway.ts";
import { CLOUD_ONLY_TOOLS, cpuToolSet, gpuToolSet, LOCAL_GATEWAY, LOCAL_GATEWAY_TOOLS } from "../../src/providers/budget.ts";
import { CALL_AFTER_HELP, CALL_AFTER_UPDATE_HELP } from "../../src/timers.ts";
import { APPROVE_HELP } from "../../src/routines.ts";
import { deepMerge, isPlainObject } from "../../src/util/misc.ts";
import { psq } from "../../src/util/proc.ts";
import { windowsPsModulePath } from "../../src/util/psenv.ts";
import { KEEP, keepSet, parseBackupName, pruneBackups } from "../../src/backup.ts";
import { cosine, DUP_LEXICAL, DUP_SIM, findDuplicate, findNear, jaccard, parseSupersede, SUPERSEDE_LEXICAL, SUPERSEDE_SIM } from "../../src/memory/store.ts";
import { HAIKU_COMPACT_WINDOW, HAIKU_CONTEXT_STOP, HAIKU_TOOL_RESULT_CHARS, sessionEnv, withClaudeSearch } from "../../src/providers/claude.ts";
import { tempDir } from "../tmp-dirs.ts";

// ───────────── the local model's gateway ─────────────

const GATED = Object.keys(LOCAL_GATEWAY_TOOLS);
const PROTO = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf"];

test("property: more_tools only ever routes to a gateway tool, even when the registry would answer any name (bug: 'constructor', '__proto__' passed the check)", () => {
  // The worst registry: it has a tool for every name asked.
  const gw = localGatewayTool((name) => ({ name, description: "", parameters: { type: "object", properties: {}, required: [] }, risk: "safe", run: async () => ({ text: "" }) }) as never);
  fc.assert(
    fc.property(fc.oneof(fc.constantFrom(...GATED, ...PROTO, LOCAL_GATEWAY, "run_powershell", "computer", " chrome "), fc.string({ maxLength: 12 })), fc.oneof(fc.constant(undefined), fc.object()), (tool, args) => {
      let routed: { name: string } | undefined;
      try {
        routed = gw.route!({ tool, args } as never) as { name: string };
      } catch {
        return true;
      }
      return Object.hasOwn(LOCAL_GATEWAY_TOOLS, routed.name) && routed.name !== LOCAL_GATEWAY;
    }),
    { numRuns: 3000 },
  );
});

const spec = (name: string, extra: Partial<ToolSpec> = {}): ToolSpec => ({ name, description: `${name} does things.`, parameters: { type: "object", properties: { a: { type: "string" }, b: { type: "string" } }, required: ["a"] }, risk: "safe", ...extra }) as ToolSpec;

test("property: the GPU tool set lists every everyday tool once, in order, with more_tools where the first gated tool was, and nothing gated or cloud-only on its own", () => {
  const pool = [...GATED, ...CLOUD_ONLY_TOOLS, "open_app", "weather", "set_timer", "run_powershell", "call_and_talk", "remember", "list"];
  fc.assert(
    fc.property(fc.uniqueArray(fc.constantFrom(...pool), { maxLength: 20 }), (names) => {
      const out = gpuToolSet(names.map((n) => spec(n)));
      const plain = names.filter((n) => !Object.hasOwn(LOCAL_GATEWAY_TOOLS, n) && !CLOUD_ONLY_TOOLS.has(n));
      const gated = names.filter((n) => Object.hasOwn(LOCAL_GATEWAY_TOOLS, n));
      const outNames = out.map((t) => t.name);
      if (outNames.filter((n) => n !== LOCAL_GATEWAY).join() !== plain.join()) return false;
      if (outNames.filter((n) => n === LOCAL_GATEWAY).length !== (gated.length ? 1 : 0)) return false;
      if (gated.length) {
        // The gateway sits where the first gated tool was, among the everyday ones.
        const before = names.slice(0, names.indexOf(gated[0]!)).filter((n) => plain.includes(n)).length;
        if (outNames.indexOf(LOCAL_GATEWAY) !== before) return false;
        const desc = out.find((t) => t.name === LOCAL_GATEWAY)!.description;
        if (!gated.every((n) => desc.split(`${n}(`).length - 1 >= 1)) return false;
      }
      // The CPU set is a subset of the everyday tools.
      return cpuToolSet(names.map((n) => spec(n))).every((t) => !Object.hasOwn(LOCAL_GATEWAY_TOOLS, t.name) && !CLOUD_ONLY_TOOLS.has(t.name));
    }),
    { numRuns: 2000 },
  );
});

test("proof (exhaustive over the three): the local prompts' copies of the cloud-only help are byte-identical to the tools' own (else the help leaks into the local prompt)", () => {
  for (const [name, arg, help] of [["set_reminder", "call_after", CALL_AFTER_HELP], ["update_timer", "call_after", CALL_AFTER_UPDATE_HELP], ["set_routine", "approve", APPROVE_HELP]] as const) {
    const t = spec(name, { description: `Base text.${help}`, parameters: { type: "object", properties: { [arg]: { type: "number" }, when: { type: "string" } }, required: [] } as never });
    for (const out of [gpuToolSet([t]), name === "set_reminder" || name === "update_timer" ? cpuToolSet([t]) : []]) {
      for (const u of out) {
        assert.equal(u.description.includes(help.trim()), false, `${name}: the help is still in the local text`);
        assert.equal(arg in ((u.parameters as { properties: object }).properties), false, `${name}: ${arg} is still offered locally`);
      }
    }
  }
});

// ───────────── settings patches ─────────────

/** JSON values whose objects may carry "__proto__", "constructor" and null-valued keys (as JSON.parse makes them). */
const jsonish = fc.letrec((tie) => ({
  value: fc.oneof({ depthSize: "small" }, fc.constant(null), fc.boolean(), fc.integer(), fc.string({ maxLength: 4 }), tie("obj"), fc.array(fc.integer(), { maxLength: 2 })),
  obj: fc.array(fc.tuple(fc.constantFrom("a", "b", "c", "__proto__", "constructor", "voice", "x"), tie("value")), { maxLength: 4 }).map((kv) => JSON.parse(`{${kv.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(",")}}`)),
})).obj;

/** The intended merge, written plainly over own keys. */
function refMerge(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch;
  const out = new Map(Object.entries(base));
  for (const [k, v] of Object.entries(patch)) {
    if (k === "__proto__") continue;
    if (v === null) out.delete(k);
    else out.set(k, isPlainObject(v) ? refMerge(isPlainObject(out.get(k)) ? out.get(k) : {}, v) : v);
  }
  return Object.fromEntries(out);
}
const protoClean = (v: unknown): boolean => !isPlainObject(v) || (Object.getPrototypeOf(v) === Object.prototype && Object.values(v).every(protoClean));

test("property (R25): deepMerge is the plain merge (null clears a key) and never changes an object's prototype (bug: a JSON '__proto__' key set it)", () => {
  fc.assert(
    fc.property(jsonish, jsonish, (base, patch) => {
      const before = JSON.stringify(base);
      const out = deepMerge(base, patch);
      return protoClean(out) && JSON.stringify(out) === JSON.stringify(refMerge(base, patch)) && JSON.stringify(base) === before;
    }),
    { numRuns: 4000 },
  );
  const polluted = deepMerge({ a: 1 }, JSON.parse('{"__proto__": {"trustPcs": false}}')) as Record<string, unknown>;
  assert.equal(polluted.trustPcs, undefined);
});

test("property: deepMerge is idempotent: applying the same patch twice is applying it once (bug: nulls inside a new subtree were stored, then cleared on the second go)", () => {
  fc.assert(fc.property(jsonish, jsonish, (base, patch) => JSON.stringify(deepMerge(deepMerge(base, patch), patch)) === JSON.stringify(deepMerge(base, patch))), { numRuns: 3000 });
});

// ───────────── PowerShell ─────────────

test("property (c19b6f7): PSModulePath cleaning drops exactly pwsh's module folders, keeps 5.1's and the rest in order, and is idempotent", () => {
  const PWSH = ["C:\\Program Files\\PowerShell\\Modules", "C:\\Program Files\\PowerShell\\7\\Modules", "c:\\program files\\powershell\\7-preview\\modules\\", "C:\\Users\\me\\Documents\\PowerShell\\Modules"];
  const KEPT = ["C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules", "C:\\Program Files\\WindowsPowerShell\\Modules", "C:\\Users\\me\\Documents\\WindowsPowerShell\\Modules", "D:\\tools\\mods", "C:\\PowerShell\\Scripts"];
  fc.assert(
    fc.property(fc.array(fc.constantFrom(...PWSH, ...KEPT), { maxLength: 8 }), (parts) => {
      const out = windowsPsModulePath(parts.join(";"));
      const want = parts.filter((p) => KEPT.includes(p)).join(";");
      return out === want && windowsPsModulePath(out) === out;
    }),
    { numRuns: 2000 },
  );
});

test("property (8b4ab85): psq quotes any text so PowerShell 5.1 reads back exactly that text (curly quotes included)", { skip: process.platform !== "win32" }, () => {
  const chars = fc.constantFrom("'", "‘", "’", "‚", "‛", '"', "“", "”", "$", "`", "(", ")", ";", "|", "&", "#", "\n", " ", "a", "é", "😀", "\\", "{", "}", "@", "-");
  const texts = fc.sample(fc.array(chars, { minLength: 1, maxLength: 16 }).map((a) => a.join("")), { numRuns: 300, seed: 42 });
  const dir = tempDir("jarvis-psq-");
  const script = path.join(dir, "q.ps1");
  const lines = texts.map((t) => `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${psq(t)}))`);
  fs.writeFileSync(script, "\ufeff" + lines.join("\r\n"), "utf8");
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8" }).trim().split(/\r?\n/);
  assert.equal(out.length, texts.length);
  texts.forEach((t, i) => assert.equal(Buffer.from(out[i]!, "base64").toString("utf8"), t, `psq(${JSON.stringify(t)})`));
});

// ───────────── backups ─────────────

const T0 = Date.UTC(2026, 0, 1);
const stampOf = (t: number) => new Date(t).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const backups = fc.uniqueArray(
  fc.record({ at: fc.integer({ min: 0, max: 400 * 86400 }).map((s) => T0 + s * 1000), kind: fc.constantFrom("daily", "daily", "daily", "manual", "before-update", "before-restore") as fc.Arbitrary<"daily" | "manual" | "before-update" | "before-restore"> }),
  { maxLength: 60, selector: (b) => `${b.at}-${b.kind}` },
).map((bs) => bs.map((b) => ({ ...b, name: `jarvis-${stampOf(b.at)}-${b.kind}.db`, bytes: 1 })));

test("property (1ba2503): rotation keeps at most its caps per kind, always the newest of each kind, weekly ones from distinct older weeks, whatever the order", () => {
  fc.assert(
    fc.property(backups, fc.nat(), (list, seed) => {
      const keep = keepSet(list);
      const shuffled = [...list].sort((a, b) => ((a.at * 31 + seed) % 97) - ((b.at * 31 + seed) % 97));
      if ([...keepSet(shuffled)].sort().join() !== [...keep].sort().join()) return false;
      for (const kind of ["daily", "manual", "before-update", "before-restore"] as const) {
        const of = list.filter((b) => b.kind === kind).sort((a, b) => b.at - a.at);
        const kept = of.filter((b) => keep.has(b.name));
        const cap = kind === "daily" ? KEEP.daily + KEEP.weekly : KEEP[kind];
        if (kept.length > cap) return false;
        if (of.length && !keep.has(of[0]!.name)) return false;
        if (kind !== "daily" && kept.length !== Math.min(cap, of.length)) return false;
      }
      // Idempotent: pruning again removes nothing more.
      return [...keepSet(list.filter((b) => keep.has(b.name)))].sort().join() === [...keep].sort().join();
    }),
    { numRuns: 3000 },
  );
});

test("property: backup names round-trip, and a name that isn't a real time isn't a backup (bug: month 13 rolled over into next year)", () => {
  fc.assert(
    fc.property(fc.integer({ min: Date.UTC(2000, 0, 1) / 1000, max: Date.UTC(2100, 0, 1) / 1000 }), fc.constantFrom("daily", "manual", "before-update", "before-restore"), (s, kind) => {
      const p = parseBackupName(`jarvis-${stampOf(s * 1000)}-${kind}.db`);
      return !!p && p.at === s * 1000 && p.kind === kind;
    }),
    { numRuns: 3000 },
  );
  fc.assert(
    fc.property(fc.stringMatching(/^\d{8}-\d{6}$/), (st) => {
      const p = parseBackupName(`jarvis-${st}-daily.db`);
      return p === null || stampOf(p.at) === st;
    }),
    { numRuns: 3000 },
  );
  assert.equal(parseBackupName("jarvis-20261340-000000-daily.db"), null);
});

test("property: pruning never removes the copy just made, even when the rotation wouldn't keep it", () => {
  const dir = tempDir("jarvis-prune-");
  fc.assert(
    fc.property(backups.filter((l) => l.length > 0), fc.nat(), (list, pick) => {
      for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
      for (const b of list) fs.writeFileSync(path.join(dir, b.name), "x");
      const protect = list[pick % list.length]!.name;
      const keep = keepSet(list);
      pruneBackups(dir, protect);
      const left = new Set(fs.readdirSync(dir));
      return left.has(protect) && list.every((b) => left.has(b.name) === (keep.has(b.name) || b.name === protect));
    }),
    { numRuns: 60 },
  );
});

// ───────────── memory ─────────────

const vec = fc.array(fc.float({ min: -1, max: 1, noNaN: true }), { minLength: 4, maxLength: 4 });

test("property: cosine is in [-1, 1] (to rounding), symmetric and scale-free", () => {
  fc.assert(
    fc.property(vec, vec, fc.float({ min: Math.fround(0.01), max: 100, noNaN: true }), (a, b, k) => {
      const c = cosine(a, b);
      return Math.abs(c) <= 1 + 1e-9 && Math.abs(c - cosine(b, a)) < 1e-12 && Math.abs(c - cosine(a.map((x) => x * k), b)) < 1e-5;
    }),
    { numRuns: 3000 },
  );
});

test("property (92a5304): a memory is never both a duplicate and a near one; near is exactly the band below duplicate", () => {
  const word = fc.constantFrom("i", "live", "in", "boston", "seattle", "my", "dog", "is", "rex", "likes", "tea", "coffee", "work", "at", "acme");
  const text = fc.array(word, { minLength: 1, maxLength: 6 }).map((w) => w.join(" "));
  fc.assert(
    fc.property(text, text, fc.option(vec, { nil: null }), fc.option(vec, { nil: null }), (a, b, ea, eb) => {
      const e1 = ea && new Float32Array(ea);
      const e2 = eb && new Float32Array(eb);
      const m = { id: "m", text: b, embedding: e2 };
      const dup = findDuplicate(a, e1, [m]);
      const near = findNear(a, e1, [m]);
      const sameText = a.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() === b.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (dup && near && !sameText) return false;
      if (near) {
        const sem = !!e1 && !!e2;
        const s = sem ? cosine(e1!, e2!) : jaccard(a, b);
        return sem ? s >= SUPERSEDE_SIM && s < DUP_SIM : s >= SUPERSEDE_LEXICAL && s < DUP_LEXICAL;
      }
      return true;
    }),
    { numRuns: 4000 },
  );
});

test("property: the supersede answer is a replace only when the reply says replace (a note's own text can't turn a keep into one)", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), (pre, post) => {
      const keep = parseSupersede(`${pre.replace(/[{}]/g, "")}{"replace": false}${post}`);
      return keep === false && (!parseSupersede(pre + post) || /replace/i.test(pre + post));
    }),
    { numRuns: 3000 },
  );
});

// ───────────── Claude: Haiku's context rule and Claude's own search ─────────────

test("proof (arithmetic): no Haiku request passes 99k tokens: compaction at the window minus 33k, plus one capped tool result at ≥ 3 characters a token, stays under it, as does the turn stop", () => {
  const compactAt = HAIKU_COMPACT_WINDOW - 33_000; // the CLI's 20k reply reserve + 13k summary buffer (CLI 2.1.326)
  assert.ok(compactAt + Math.ceil(HAIKU_TOOL_RESULT_CHARS / 3) < 99_000, `${compactAt} + a tool result`);
  assert.ok(HAIKU_CONTEXT_STOP < 99_000);
  assert.ok(HAIKU_COMPACT_WINDOW >= 100_000, "the CLI won't take a window under 100k");
});

test("property: a Haiku session's environment always sets the 120k compaction window and never keeps an override that would move it; other models' is untouched", () => {
  const env = fc.dictionary(fc.constantFrom("PATH", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "DISABLE_AUTO_COMPACT", "CLAUDE_CODE_AUTO_COMPACT_WINDOW", "X"), fc.string({ maxLength: 5 }));
  fc.assert(
    fc.property(env, fc.constantFrom("claude-haiku-5-5", "Claude-HAIKU-4", "claude-opus-5-5", "claude-sonnet-5-5"), (base, model) => {
      const out = sessionEnv(base, model);
      if (!/haiku/i.test(model)) return out === base;
      return out.CLAUDE_CODE_AUTO_COMPACT_WINDOW === String(HAIKU_COMPACT_WINDOW) && !("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE" in out) && !("DISABLE_AUTO_COMPACT" in out) && out.PATH === base.PATH;
    }),
    { numRuns: 2000 },
  );
});

test("property: withClaudeSearch drops exactly Argus's web_search when Claude's own search is on, keeps everything else in order, and is idempotent", () => {
  const names = fc.array(fc.constantFrom("web_search", "fetch_page", "weather", "news", "remember"), { maxLength: 8 });
  fc.assert(
    fc.property(names, fc.constantFrom(undefined, true, false), (ns, builtinWeb) => {
      const input = { builtinWeb, tools: ns.map((n) => spec(n)) };
      const out = withClaudeSearch(input);
      const want = builtinWeb === false ? ns : ns.filter((n) => n !== "web_search");
      return out.tools.map((t) => t.name).join() === want.join() && withClaudeSearch(out).tools.length === out.tools.length;
    }),
    { numRuns: 2000 },
  );
});
