/**
 * How long real turns take, read-only from the running Argus's own records: `jarvis.db` (messages) and
 * `logs/core.log` ("turn done" lines: ttft and total as the provider measured them, and since 1.18 also
 * add memory recall, message → first text and how the Claude session was had; "first audio" lines the first spoken
 * audio sent to a phone). No model, no connection to Argus, nothing written.
 *   cd core; node --experimental-transform-types --no-warnings scripts/turn-latency.ts            last 21 days
 *   ... scripts/turn-latency.ts --days 7 --list                                                    and every turn
 *   ... scripts/turn-latency.ts --data D:\other\Argus                                             another data dir
 * Per origin (phone voice, phone typed, PC voice, PC typed): the model, message → first text, → done, tool calls,
 * model round-trips, whether the Claude session was cold (first turn of the chat, or the last one over 10 min before),
 * and the chat's size before the turn (a rough token count of its messages).
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dataDirDefault } from "../src/util/appdirs.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const days = Number(opt("--days") ?? 21);
const dataDir = opt("--data") ?? dataDirDefault();
const list = args.includes("--list");
const since = Date.now() - days * 864e5;

/** Claude CLI sessions close after this long idle (providers/claude.ts IDLE_CLOSE_MS), so the next turn spawns one. */
const IDLE_CLOSE_MS = 10 * 60_000;

type Msg = { id: string; conversation_id: string; role: string; text: string; created_at: number; model: string | null; source: string | null; error: string | null; tool_calls_json: string | null; trace_json: string | null };
/** A "turn done" line. Since 1.18 it also says recallMs, firstTextMs (from the message arriving) and session. */
type LogTurn = { at: number; model: string; voice: boolean; ttftMs?: number; totalMs?: number; tools: string[]; recallMs?: number; firstTextMs?: number; session?: string };

const db = new DatabaseSync(join(dataDir, "jarvis.db"), { readOnly: true });
const msgs = db.prepare("SELECT id, conversation_id, role, text, created_at, model, source, error, tool_calls_json, trace_json FROM messages WHERE created_at > ? ORDER BY created_at").all(since - 864e5) as Msg[];

const logTurns: LogTurn[] = [];
/** "first audio" lines (since 1.18): a phone's first spoken audio, ms after its message arrived. */
const firstAudio = new Map<string, number[]>();
for (const f of ["core.log.1", "core.log"]) {
  const p = join(dataDir, "logs", f);
  if (!existsSync(p)) continue;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.includes('"turn done"') && !line.includes('"first audio"')) continue;
    try {
      const j = JSON.parse(line);
      const at = Date.parse(j.ts);
      if (j.msg === "turn done") logTurns.push({ at, model: j.model, voice: !!j.voice, ttftMs: j.ttftMs, totalMs: j.totalMs, tools: j.tools ?? [], recallMs: j.recallMs, firstTextMs: j.firstTextMs, session: j.session });
      else if (typeof j.conversationId === "string" && typeof j.ms === "number") firstAudio.set(j.conversationId, [...(firstAudio.get(j.conversationId) ?? []), j.ms]);
    } catch { /* a cut line */ }
  }
}

const byConv = new Map<string, Msg[]>();
for (const m of msgs) {
  const l = byConv.get(m.conversation_id) ?? [];
  l.push(m);
  byConv.set(m.conversation_id, l);
}

type Row = { pre?: number; recall?: number; session?: string; audio?: number; at: number; origin: string; model: string; first?: number; done: number; tools: number; rounds: number; cold: boolean; ctxTok: number; replyChars: number; text: string; error?: string };
const rows: Row[] = [];
const usedLog = new Set<LogTurn>();
for (const [, conv] of byConv) {
  for (let i = 0; i < conv.length; i++) {
    const u = conv[i];
    if (u.role !== "user" || u.created_at < since || !u.source || u.source === "system") continue;
    const a = conv.slice(i + 1).find((m) => m.role === "assistant");
    if (!a) continue;
    // A later user message before the answer (a queued one) belongs to the same reply: skip the earlier one.
    if (conv.slice(i + 1).findIndex((m) => m.role === "user") !== -1 && conv.slice(i + 1).findIndex((m) => m.role === "user") < conv.slice(i + 1).indexOf(a)) continue;
    const prevA = [...conv.slice(0, i)].reverse().find((m) => m.role === "assistant");
    const cold = !prevA || u.created_at - prevA.created_at > IDLE_CLOSE_MS;
    const ctxChars = conv.slice(0, i).reduce((n, m) => n + m.text.length + (m.trace_json?.length ?? 0), 0);
    let tools = 0;
    let rounds = 1;
    try { tools = a.tool_calls_json ? (JSON.parse(a.tool_calls_json) as unknown[]).length : 0; } catch { /* */ }
    try { if (a.trace_json) rounds = (JSON.parse(a.trace_json) as { role: string }[]).filter((t) => t.role === "assistant").length + 1; } catch { /* */ }
    // The provider's own measure: the "turn done" line written as the reply finished. The assistant row is saved when
    // the turn starts, so the end comes from the log.
    const lt = logTurns.find((t) => !usedLog.has(t) && t.model === a.model && t.at >= u.created_at && t.at - u.created_at < 5 * 60_000);
    if (!lt) continue;
    usedLog.add(lt);
    const done = lt.at - u.created_at;
    const pre = lt.totalMs !== undefined ? Math.max(0, done - lt.totalMs) : undefined;
    const origin = (u.source ?? "?").replace("desktop-", "pc-");
    // Before 1.18 the provider's ttft started after memory recall, so this older estimate leaves recall out.
    const first = lt.firstTextMs ?? (lt.ttftMs !== undefined && pre !== undefined ? pre + lt.ttftMs : undefined);
    const audio = firstAudio.get(a.conversation_id)?.find((ms) => ms >= (first ?? 0) - 50 && ms <= done + 30_000);
    rows.push({
      at: u.created_at, origin, model: a.model ?? "?", done, tools, rounds, cold: lt.session ? lt.session !== "warm" : cold, ctxTok: Math.round(ctxChars / 4),
      first, pre, recall: lt.recallMs, session: lt.session, audio,
      replyChars: a.text.length, text: u.text.slice(0, 60).replace(/\s+/g, " "), ...(a.error ? { error: a.error.slice(0, 60) } : {}),
    });
  }
}
rows.sort((x, y) => x.at - y.at);

const pct = (xs: number[], p: number) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const sec = (ms: number) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : "-");
const groups = new Map<string, Row[]>();
for (const r of rows) {
  const k = `${r.origin} · ${r.model}`;
  groups.set(k, [...(groups.get(k) ?? []), r]);
}

console.log(`Turns in the last ${days} days from ${dataDir} (${rows.length} answered, ${logTurns.length} "turn done" log lines)\n`);
console.log("origin · model".padEnd(40), "n".padStart(4), " before model p50", " first text p50/p90", "  done p50/p90", " tools", " rounds", " cold", " ctx tok p50", " reply chars p50");
for (const [k, rs] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
  const first = rs.map((r) => r.first).filter((x): x is number => x !== undefined);
  console.log(
    k.slice(0, 40).padEnd(40), String(rs.length).padStart(4),
    `${sec(pct(rs.map((r) => r.pre).filter((x): x is number => x !== undefined), 50))} s`.padStart(17),
    `${sec(pct(first, 50))}/${sec(pct(first, 90))} s`.padStart(19),
    `${sec(pct(rs.map((r) => r.done), 50))}/${sec(pct(rs.map((r) => r.done), 90))} s`.padStart(15),
    (rs.reduce((n, r) => n + r.tools, 0) / rs.length).toFixed(1).padStart(6),
    (rs.reduce((n, r) => n + r.rounds, 0) / rs.length).toFixed(1).padStart(7),
    `${Math.round((100 * rs.filter((r) => r.cold).length) / rs.length)}%`.padStart(5),
    String(pct(rs.map((r) => r.ctxTok), 50)).padStart(12),
    String(pct(rs.map((r) => r.replyChars), 50)).padStart(16),
  );
}

// Claude turns, cold vs warm session: what spawning the CLI costs.
const claude = rows.filter((r) => r.model.startsWith("claude-") && r.first !== undefined);
const cold = claude.filter((r) => r.cold).map((r) => r.first!);
const warm = claude.filter((r) => !r.cold).map((r) => r.first!);
console.log(`\nClaude, message → first text: cold session p50 ${sec(pct(cold, 50))} s (n ${cold.length}), warm p50 ${sec(pct(warm, 50))} s (n ${warm.length})`);
for (const model of [...new Set(claude.map((r) => r.model))]) {
  const cell = (c: boolean, t: boolean) => {
    const xs = claude.filter((r) => r.model === model && r.cold === c && (r.tools > 0) === t).map((r) => r.first!);
    return `${sec(pct(xs, 50))} s (n ${xs.length})`;
  };
  console.log(`  ${model}: no tools cold ${cell(true, false)}, warm ${cell(false, false)}; with tools cold ${cell(true, true)}, warm ${cell(false, true)}`);
}

const newer = rows.filter((r) => r.session || r.recall !== undefined);
if (newer.length) {
  console.log(`
Since 1.18's timing fields (${newer.length} turns):`);
  const recall = newer.map((r) => r.recall).filter((x): x is number => x !== undefined);
  console.log(`  memory recall before the model: p50 ${pct(recall, 50)} ms, p90 ${pct(recall, 90)} ms`);
  for (const how of ["warm", "spare", "new", "resumed"]) {
    const xs = newer.filter((r) => r.session === how && r.first !== undefined).map((r) => r.first!);
    if (xs.length) console.log(`  Claude session ${how.padEnd(7)}: message → first text p50 ${sec(pct(xs, 50))} s, p90 ${sec(pct(xs, 90))} s (n ${xs.length})`);
  }
  const audio = rows.map((r) => r.audio).filter((x): x is number => x !== undefined);
  if (audio.length) console.log(`  phone voice, message → first spoken audio sent: p50 ${sec(pct(audio, 50))} s, p90 ${sec(pct(audio, 90))} s (n ${audio.length})`);
}

if (list) {
  console.log("\nEvery turn:");
  for (const r of rows) console.log(new Date(r.at).toISOString().slice(5, 16), r.origin.padEnd(12), r.model.slice(0, 18).padEnd(18), `pre ${sec(r.pre ?? NaN)}`.padEnd(8), `first ${sec(r.first ?? NaN)}`.padEnd(10), `done ${sec(r.done)}`.padEnd(10), `t${r.tools} r${r.rounds}`, r.session ?? (r.cold ? "cold" : "warm"), r.recall !== undefined ? `recall ${r.recall}ms` : "", r.audio !== undefined ? `audio ${sec(r.audio)}` : "", `ctx ${r.ctxTok}`, `"${r.text}"`, r.error ? `ERR ${r.error}` : "");
}
