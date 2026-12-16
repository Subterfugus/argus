/**
 * Codex rollouts (%USERPROFILE%\.codex\sessions\YYYY\MM\DD\rollout-*.jsonl). One {timestamp, type, payload} per line:
 *   session_meta                 id (the thread id T3 Code knows), cwd, originator, git.branch
 *   turn_context                 model, cwd
 *   event_msg task_started       a turn began; task_complete ended it; turn_aborted stopped it
 *   event_msg item_started / item_completed   item.type CommandExecution { command, aggregated_output, exit_code,
 *                                status }, FileChange { changes: [{ path, diff | unified_diff | kind }] },
 *                                AgentMessage { text }, UserMessage { content }
 *   response_item custom_tool_call name apply_patch   the patch text (older Codex builds)
 *   event_msg exec_command_begin / exec_command_end, patch_apply_begin   older event names, read the same way
 * Anything else is ignored.
 */
import { addCreated, addHunks, entryTime, finishCommand, parseApplyPatch, parseUnifiedDiff, setActivity, setNote, startCommand, touch, type AgentModel } from "./model.ts";
import { clip, oneLine } from "./text.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const SKIP_PREFIXES = ['{"type":"token_usage_record"', '{"type":"world_state"'];

export function parseCodexLine(line: string): Obj | null {
  for (const p of SKIP_PREFIXES) if (line.startsWith(p)) return null;
  // token_count events and big tool lists carry nothing for the wall.
  if (line.includes('"type":"token_count"') && line.length > 200 && !line.includes('"item"')) return null;
  try {
    const e = JSON.parse(line);
    return isObj(e) ? e : null;
  } catch {
    return null;
  }
}

/** ["pwsh.exe", "-Command", "npm test"] → "npm test". */
export function commandText(cmd: unknown): string {
  if (typeof cmd === "string") return cmd;
  if (!Array.isArray(cmd)) return "";
  const parts = cmd.map((c) => String(c));
  const shell = /(?:^|[\\/])(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?$/i.test(parts[0] ?? "");
  const flag = parts.findIndex((p) => /^(?:-Command|-c|-lc|\/c|\/C)$/.test(p));
  if (shell && flag >= 0 && parts[flag + 1] !== undefined) return parts.slice(flag + 1).join(" ");
  return parts.join(" ");
}

function onCommand(m: AgentModel, item: Obj, done: boolean, at: number): void {
  const id = str(item.id) || str(item.call_id);
  if (!id) return;
  if (!m.commands.some((c) => c.id === id)) {
    startCommand(m, id, commandText(item.command), undefined, at);
    setActivity(m, `Running ${oneLine(commandText(item.command), 80)}`, at);
  }
  if (!done) return;
  const out = str(item.aggregated_output) || [str(item.stdout), str(item.stderr)].filter(Boolean).join("\n") || str(item.formatted_output);
  const code = typeof item.exit_code === "number" ? item.exit_code : undefined;
  const failed = (code !== undefined && code !== 0) || /fail|error|declined/i.test(str(item.status));
  finishCommand(m, id, out, failed ? "failed" : "ok", code, at);
  setActivity(m, undefined, at);
}

function onFileChange(m: AgentModel, item: Obj, at: number): void {
  const id = str(item.id) || str(item.call_id) || `fc${at}`;
  const changes = Array.isArray(item.changes) ? item.changes.filter(isObj) : isObj(item.changes) ? Object.entries(item.changes).map(([path, v]) => ({ path, ...(isObj(v) ? v : {}) })) : [];
  changes.forEach((c, i) => {
    const file = str(c.path);
    const kind = isObj(c.kind) ? c.kind : c;
    const diff = str(c.diff) || str(c.unified_diff) || str((kind as Obj).unified_diff);
    const add = isObj(c.add) ? c.add : null;
    if (diff) for (const f of parseUnifiedDiff(diff, file)) addHunks(m, `${id}:${i}`, file || f.file, f.hunks, at);
    else if (add && typeof add.content === "string") addCreated(m, `${id}:${i}`, file, add.content, at);
    else if (typeof c.content === "string" && /add/i.test(str((kind as Obj).type) || str(c.type))) addCreated(m, `${id}:${i}`, file, c.content, at);
  });
}

/** Feeds one rollout line into the agent's model. */
export function feedCodex(m: AgentModel, e: Obj, now = Date.now()): void {
  const at = entryTime(e, now);
  const p = isObj(e.payload) ? e.payload : null;
  if (!p) return;
  switch (e.type) {
    case "session_meta": {
      if (str(p.id)) m.nativeId = str(p.id);
      if (str(p.cwd)) m.cwd = str(p.cwd);
      if (str(p.originator)) m.entrypoint = str(p.originator);
      const git = isObj(p.git) ? p.git : null;
      if (git && str(git.branch)) m.branch = clip(str(git.branch), 80);
      if (!m.startedAt) m.startedAt = at;
      return;
    }
    case "turn_context": {
      if (str(p.model)) m.model = clip(str(p.model), 60);
      if (str(p.cwd)) m.cwd = str(p.cwd);
      return;
    }
    case "response_item": {
      if (p.type === "custom_tool_call" && p.name === "apply_patch") {
        const id = str(p.call_id) || str(p.id);
        for (const [i, f] of parseApplyPatch(str(p.input)).entries()) addHunks(m, `${id}:${i}`, f.file, f.hunks, at, f.created);
        setActivity(m, "Editing files", at);
      }
      return;
    }
    case "event_msg":
      break;
    default:
      return;
  }
  switch (p.type) {
    case "task_started":
      m.phase = "working";
      touch(m, at);
      return;
    case "task_complete":
      m.phase = "idle";
      if (str(p.last_agent_message)) setNote(m, str(p.last_agent_message), at);
      setActivity(m, undefined, at);
      touch(m, at);
      return;
    case "turn_aborted":
      m.phase = "stopped";
      setActivity(m, undefined, at);
      touch(m, at);
      return;
    case "exec_command_begin":
      onCommand(m, { id: p.call_id, command: p.command }, false, at);
      return;
    case "exec_command_end":
      onCommand(m, { id: p.call_id, command: p.command, aggregated_output: p.aggregated_output, stdout: p.stdout, stderr: p.stderr, exit_code: p.exit_code }, true, at);
      return;
    case "patch_apply_begin":
      onFileChange(m, { id: p.call_id, changes: p.changes }, at);
      return;
    case "item_started":
    case "item_completed": {
      const item = isObj(p.item) ? p.item : null;
      if (!item) return;
      const done = p.type === "item_completed";
      if (item.type === "CommandExecution") onCommand(m, item, done, at);
      else if (item.type === "FileChange" && done) onFileChange(m, item, at);
      else if (item.type === "AgentMessage" && done) setNote(m, str(item.text) || contentText(item.content), at);
      else if (item.type === "UserMessage" && done) {
        const t = contentText(item.content);
        if (t && !m.firstPrompt) m.firstPrompt = oneLine(t, 120);
        if (t) m.lastPrompt = oneLine(t, 120);
        touch(m, at);
      }
      return;
    }
    default:
      return;
  }
}

function contentText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((x) => (isObj(x) && typeof x.text === "string" ? x.text : "")).join(" ");
}
