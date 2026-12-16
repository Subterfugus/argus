/**
 * Claude Code session transcripts (<config dir>/projects/<cwd as dashes>/<session id>.jsonl, and a subagent's
 * <session id>/subagents/agent-<id>.jsonl beside it). One JSON object per line; the wall reads:
 *   custom-title / last-prompt / summary   a title (T3 Code writes the thread title as custom-title)
 *   user        cwd, gitBranch, entrypoint; a prompt (string content) or tool_result blocks plus toolUseResult:
 *                 Edit/MultiEdit/Write: { filePath, structuredPatch: [{oldStart,newStart,lines}] } or a create
 *                 { type: "create", content }; Bash/PowerShell: { stdout, stderr, interrupted, backgroundTaskId };
 *                 any tool: bashEditDiff { files: [{ filePath, hunks }] } for files a command changed
 *   assistant   model, text, tool_use blocks, stop_reason (end_turn = its turn is over)
 * Unknown entry types and fields are ignored, so a newer Claude Code shows less rather than breaking.
 */
import { addCreated, addHunks, addReplace, entryTime, finishCommand, setActivity, setNote, startCommand, touch, type AgentModel, type RawHunk } from "./model.ts";
import { clip, displayPath, oneLine } from "./text.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Entry types worth parsing; the rest (API request logs, attachments) are skipped before JSON.parse. */
const SKIP_PREFIXES = ['{"type":"api-request', '{"type":"attachment"', '{"type":"atis', '{"type":"queue-operation"', '{"type":"session-owner"', '{"type":"cost-state"', '{"type":"tools-used"', '{"type":"file-history-snapshot"'];

const COMMAND_TOOLS = new Set(["Bash", "PowerShell"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

export function parseLine(line: string): Obj | null {
  for (const p of SKIP_PREFIXES) if (line.startsWith(p)) return null;
  try {
    const e = JSON.parse(line);
    return isObj(e) ? e : null;
  } catch {
    return null;
  }
}

/** Is this user text a real prompt (not a slash command echo, hook output or system reminder)? */
function isPrompt(text: string): boolean {
  const t = text.trimStart();
  return !!t && !/^<(command-|local-command|system-reminder|user-prompt-submit-hook|task-notification|bash-)/.test(t) && !t.startsWith("Caveat:");
}

function short(path: string, m: AgentModel): string {
  const p = displayPath(path, m.cwd);
  const parts = p.split("/");
  return parts.length > 2 ? parts.slice(-2).join("/") : p;
}

/** A present-tense line for the tool the agent just called. */
export function toolActivity(name: string, input: Obj, m: AgentModel): string {
  const file = str(input.file_path) || str(input.path) || str(input.notebook_path);
  switch (name) {
    case "Read":
      return `Reading ${short(file, m)}`;
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return `Editing ${short(file, m)}`;
    case "Write":
      return `Writing ${short(file, m)}`;
    case "Grep":
      return `Searching for ${oneLine(str(input.pattern), 60)}`;
    case "Glob":
      return `Finding ${oneLine(str(input.pattern), 60)}`;
    case "Bash":
    case "PowerShell":
      return oneLine(str(input.description), 100) || `Running ${oneLine(str(input.command), 80)}`;
    case "Agent":
    case "Task":
      return `Started a subagent: ${oneLine(str(input.description), 80)}`;
    case "WebSearch":
    case "WebFetch":
      return "Looking on the web";
    case "TodoWrite":
      return "Updating its plan";
    default:
      if (name.startsWith("mcp__")) return `Using ${name.split("__").slice(1).join(" ").replace(/[_-]+/g, " ")}`;
      return `Using ${name}`;
  }
}

function resultText(block: Obj): string {
  const c = block.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => (isObj(x) && typeof x.text === "string" ? x.text : "")).join("\n");
  return "";
}

function patchHunks(v: unknown): RawHunk[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObj).map((h) => ({ oldStart: Number(h.oldStart) || 0, newStart: Number(h.newStart) || 0, lines: Array.isArray(h.lines) ? h.lines : [] }));
}

function onToolResult(m: AgentModel, block: Obj, result: unknown, at: number): void {
  const id = str(block.tool_use_id);
  const call = m.pending.get(id);
  m.pending.delete(id);
  const r = isObj(result) ? result : null;
  const isError = block.is_error === true;
  // Files a command changed (sed, a formatter): Claude Code records them as bashEditDiff on any tool result.
  const bash = r && isObj(r.bashEditDiff) ? r.bashEditDiff : null;
  if (bash && Array.isArray(bash.files)) {
    bash.files.filter(isObj).forEach((f, i) => addHunks(m, `${id}:b${i}`, str(f.filePath), patchHunks(f.hunks), at));
  }
  if (!call) return;
  if (EDIT_TOOLS.has(call.name) && !isError) {
    const file = (r && str(r.filePath)) || str(call.input.file_path) || str(call.input.notebook_path);
    const hunks = r ? patchHunks(r.structuredPatch) : [];
    if (hunks.length) addHunks(m, id, file, hunks, at);
    else if (r && r.type === "create" && typeof r.content === "string") addCreated(m, id, file, r.content, at);
    else if (call.name === "Write" && typeof call.input.content === "string") addCreated(m, id, file, call.input.content, at);
    else if (call.name === "Edit") addReplace(m, id, file, str(call.input.old_string), str(call.input.new_string), at);
    else if (call.name === "MultiEdit" && Array.isArray(call.input.edits)) {
      const edits = call.input.edits.filter(isObj);
      addHunks(m, id, file, edits.map((e) => ({ lines: [...str(e.old_string).split(/\r?\n/).map((l) => `-${l}`), ...str(e.new_string).split(/\r?\n/).map((l) => `+${l}`)] })), at);
    }
  }
  if (COMMAND_TOOLS.has(call.name)) {
    const text = resultText(block);
    const out = r && (typeof r.stdout === "string" || typeof r.stderr === "string") ? [str(r.stdout), str(r.stderr)].filter((s) => s.trim()).join("\n") : text;
    if (r && (r.backgroundTaskId || /^Command running in background/.test(text))) {
      finishCommand(m, id, out || text, "background", undefined, at);
    } else if (isError || r?.interrupted === true) {
      const code = text.match(/^Exit code (\d+)/);
      // An error result's text starts with "Exit code N"; the output follows it.
      const body = out && out !== text ? out : text.replace(/^Exit code \d+\r?\n?/, "");
      finishCommand(m, id, body, "failed", code ? Number(code[1]) : undefined, at);
    } else finishCommand(m, id, out, "ok", 0, at);
  }
  if (m.pending.size === 0) setActivity(m, undefined, at);
  touch(m, at);
}

/** Feeds one transcript entry into the agent's model. */
export function feedClaude(m: AgentModel, e: Obj, now = Date.now()): void {
  const at = entryTime(e, now);
  switch (e.type) {
    case "custom-title":
      if (str(e.customTitle)) m.customTitle = oneLine(str(e.customTitle), 100);
      return;
    case "summary":
      if (!m.customTitle && str(e.summary)) m.customTitle = oneLine(str(e.summary), 100);
      return;
    case "last-prompt":
      if (str(e.lastPrompt)) m.lastPrompt = oneLine(str(e.lastPrompt), 120);
      return;
    case "user":
    case "assistant":
      break;
    default:
      return;
  }
  if (str(e.cwd)) m.cwd = str(e.cwd);
  if (str(e.gitBranch) && e.gitBranch !== "HEAD") m.branch = clip(str(e.gitBranch), 80);
  if (str(e.entrypoint)) m.entrypoint = str(e.entrypoint);
  if (str(e.sessionId) && !m.nativeId) m.nativeId = str(e.sessionId);
  const msg = isObj(e.message) ? e.message : null;
  if (!msg) return;
  if (e.type === "user") {
    if (e.isMeta === true) return;
    const c = msg.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (isObj(b) && b.type === "text" ? str(b.text) : "")).join("") : "";
    if (/^\[Request interrupted/.test(text.trimStart())) {
      m.pending.clear();
      m.phase = "stopped";
      setActivity(m, undefined, at);
      touch(m, at);
      return;
    }
    if (typeof c === "string") {
      if (isPrompt(c)) {
        if (!m.firstPrompt) m.firstPrompt = oneLine(c, 120);
        m.lastPrompt = oneLine(c, 120);
        m.phase = "working";
        touch(m, at);
      }
      return;
    }
    if (!Array.isArray(c)) return;
    let any = false;
    for (const b of c) {
      if (!isObj(b)) continue;
      if (b.type === "tool_result") {
        onToolResult(m, b, e.toolUseResult, at);
        any = true;
      } else if (b.type === "text" && isPrompt(str(b.text))) {
        if (!m.firstPrompt) m.firstPrompt = oneLine(str(b.text), 120);
        any = true;
      }
    }
    if (any) {
      m.phase = "working";
      touch(m, at);
    }
    return;
  }
  // assistant
  if (str(msg.model) && !str(msg.model).startsWith("<")) m.model = clip(str(msg.model), 60);
  const blocks = Array.isArray(msg.content) ? msg.content.filter(isObj) : [];
  let usedTool = false;
  for (const b of blocks) {
    if (b.type === "text" && str(b.text).trim()) setNote(m, str(b.text), at);
    if (b.type === "tool_use") {
      usedTool = true;
      const id = str(b.id);
      const name = str(b.name);
      const input = isObj(b.input) ? b.input : {};
      m.pending.set(id, { name, input, at });
      setActivity(m, toolActivity(name, input, m), at);
      if (COMMAND_TOOLS.has(name)) startCommand(m, id, str(input.command), str(input.description) || undefined, at);
    }
  }
  if (e.isApiErrorMessage === true) m.phase = "failed";
  else if (usedTool || msg.stop_reason === "tool_use" || msg.stop_reason == null) m.phase = "working";
  else {
    // Its turn is over: whatever it was still waiting on was cancelled or is running in the background.
    m.pending.clear();
    m.phase = "idle";
    setActivity(m, undefined, at);
  }
  touch(m, at);
}
