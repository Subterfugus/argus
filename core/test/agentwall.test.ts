/**
 * Agent wall (core/src/agentwall): transcript parsing, incremental reading, secret masking, the service's
 * lifecycle, and that its data only ever reaches the local desktop app. All fixtures are synthetic.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentWallUpdate } from "@jarvis/protocol";
import { feedClaude, parseLine } from "../src/agentwall/claude.ts";
import { commandText, feedCodex } from "../src/agentwall/codex.ts";
import { classify, defaultRoots, discover, type Roots } from "../src/agentwall/discover.ts";
import { registerAgentWall } from "../src/agentwall/index.ts";
import { MAX_HUNK_LINES, MAX_HUNKS, newModel, parseApplyPatch, parseUnifiedDiff } from "../src/agentwall/model.ts";
import { JsonlTail } from "../src/agentwall/tail.ts";
import type { T3Info } from "../src/agentwall/t3map.ts";
import { readT3Map } from "../src/agentwall/t3map.ts";
import { clip, maskSecrets, tailLines } from "../src/agentwall/text.ts";
import { fallbackLabel, readT3SignIns } from "../src/agentwall/signins.ts";
import { AgentWall, LINGER_MS, MAX_TILES, parseShortstat, placeTile, projectOf } from "../src/agentwall/wall.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const tmp = () => tempDir("jarvis-wall-");
const iso = (t: number) => new Date(t).toISOString();
const jl = (...entries: object[]) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

// ── synthetic Claude Code entries ──
const CWD = "C:\\Users\\dev\\.t3\\worktrees\\demo\\t3-0001";
const base = (t: number) => ({ cwd: CWD, sessionId: "sess-1", gitBranch: "t3/demo", entrypoint: "t3-code", timestamp: iso(t) });
const prompt = (t: number, text: string) => ({ ...base(t), type: "user", message: { role: "user", content: text } });
const toolUse = (t: number, id: string, name: string, input: object) => ({ ...base(t), type: "assistant", message: { model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" } });
const toolResult = (t: number, id: string, content: string, toolUseResult: object, isError = false) => ({
  ...base(t),
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
  toolUseResult,
});
const reply = (t: number, text: string) => ({ ...base(t), type: "assistant", message: { model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });

test("secrets in commands and output are masked, ordinary code is not", () => {
  const cases: [string, RegExp][] = [
    ["export ANTHROPIC_API_KEY=sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", /^export ANTHROPIC_API_KEY=••••$/],
    ["key is sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", /sk-ant-api03-••••/],
    ["git remote add o https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/x/y", /ghp_••••/],
    ["aws key AKIAABCDEFGHIJKLMNOP", /AKIAABCD••••/],
    ["Authorization: Bearer abcdefghijklmnop1234567890", /Bearer ••••/],
    ['{"password": "hunter2hunter2"}', /"password": "••••/],
    ["token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", /••••/],
    ["curl https://user:s3cretpass@host.example/api", /user:••••@/],
    ["key: " + "AIza" + "SyA1234567890abcdefghijklmnopqrstuv", /AIza••••/],
    ["random Xq7Lm2Pz9Rt4Vb8Nc1Kd6Hf3Jg5Ws0Ye7Ua2Io9Pl4Mk", /••••/],
  ];
  for (const [input, want] of cases) assert.match(maskSecrets(input), want, input);
  for (const kept of [
    "const token: string = await native.localToken();",
    "password = readPassword()",
    "commit 3f786850e387550fdab836ed7e6dc881de23001b",
    "C--Users-dev--t3-worktrees-demo-t3-0001-abcdef1234567890",
    "src/components/visuals/MapView.tsx",
  ]) assert.equal(maskSecrets(kept), kept);
  assert.ok(!maskSecrets("SECRET_KEY='abcdef123456'").includes("abcdef123456"));
});

test("display lines are cut, stripped of escape codes and keep the last lines of output", () => {
  assert.equal(clip("\x1b[32mok\x1b[0m\tdone"), "ok  done");
  assert.equal(clip("x".repeat(300), 50).length, 50);
  assert.deepEqual(tailLines("a\nb\nc\n\n", 2), ["b", "c"]);
  assert.deepEqual(tailLines("progress 10%\rprogress 100%"), ["progress 100%"]);
});

test("JsonlTail reads only what was appended, joins split lines, and starts from the tail of a big file", async () => {
  const dir = tmp();
  const file = path.join(dir, "s.jsonl");
  fs.writeFileSync(file, '{"a":1}\n{"a":2}\n');
  const tail = new JsonlTail(file);
  assert.deepEqual(await tail.read(), ['{"a":1}', '{"a":2}']);
  assert.deepEqual(await tail.read(), []);
  // A line written in two parts, with a multi-byte character split between them.
  const line = Buffer.from('{"t":"héllo ✓"}\n');
  fs.appendFileSync(file, line.subarray(0, 9));
  assert.deepEqual(await tail.read(), []);
  fs.appendFileSync(file, line.subarray(9));
  assert.deepEqual(await tail.read(), ['{"t":"héllo ✓"}']);
  // A new reader of a file bigger than its seed starts at a line boundary near the end.
  const big = path.join(dir, "big.jsonl");
  fs.writeFileSync(big, Array.from({ length: 2000 }, (_, i) => JSON.stringify({ i, pad: "x".repeat(40) })).join("\n") + "\n");
  const t2 = new JsonlTail(big, 4096);
  const got = await t2.read();
  assert.ok(got.length > 10 && got.length < 100, `${got.length} lines`);
  assert.equal(JSON.parse(got.at(-1)!).i, 1999);
  assert.doesNotThrow(() => got.forEach((l) => JSON.parse(l)), "no half lines");
  // Replaced by a shorter file: starts over.
  fs.writeFileSync(big, '{"i":"new"}\n');
  assert.deepEqual(await t2.read(), ['{"i":"new"}']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a Claude Code session gives its title, edits as hunks, commands with exit status, and its phase", () => {
  const m = newModel();
  const t = Date.parse("2026-11-22T10:00:00Z");
  const feed = (e: object) => feedClaude(m, e as Record<string, unknown>, t);
  feed({ type: "custom-title", customTitle: "Fix the login form", sessionId: "sess-1" });
  feed(prompt(t, "Please fix the login form"));
  assert.equal(m.phase, "working");
  feed(toolUse(t + 1, "tu1", "Edit", { file_path: `${CWD}\\src\\login.ts`, old_string: "a", new_string: "b" }));
  assert.match(m.activity ?? "", /Editing src\/login\.ts/);
  feed(toolResult(t + 2, "tu1", "ok", { filePath: `${CWD}\\src\\login.ts`, structuredPatch: [{ oldStart: 10, oldLines: 3, newStart: 10, newLines: 3, lines: [" keep", "-old line", "+new line", " keep"] }] }));
  assert.equal(m.hunks.length, 1);
  assert.equal(m.hunks[0]!.file, "src/login.ts");
  assert.deepEqual(m.hunks[0]!.lines, [" keep", "-old line", "+new line", " keep"]);
  assert.equal(m.hunks[0]!.newStart, 10);
  feed(toolUse(t + 3, "tu2", "Bash", { command: "npm test", description: "Run the tests" }));
  assert.equal(m.commands[0]!.status, "running");
  feed(toolResult(t + 4, "tu2", "Exit code 1\n1 failing\nAssertionError: expected 2", { stdout: "", stderr: "" }, true));
  assert.equal(m.commands[0]!.status, "failed");
  assert.equal(m.commands[0]!.exitCode, 1);
  assert.deepEqual(m.commands[0]!.output, ["1 failing", "AssertionError: expected 2"]);
  feed(toolUse(t + 5, "tu3", "Bash", { command: "npm test" }));
  feed(toolResult(t + 6, "tu3", "all passed", { stdout: "12 passing\n", stderr: "", interrupted: false }));
  assert.equal(m.commands[0]!.status, "ok");
  assert.equal(m.commands[0]!.exitCode, 0);
  assert.deepEqual(m.commands[0]!.output, ["12 passing"]);
  // Files a command changed (sed) come as bashEditDiff.
  feed(toolUse(t + 7, "tu4", "Bash", { command: "sed -i s/x/y/ README.md" }));
  feed(toolResult(t + 8, "tu4", "", { stdout: "", stderr: "", bashEditDiff: { files: [{ filePath: `${CWD}\\README.md`, hunks: [{ oldStart: 1, newStart: 1, lines: ["-x", "+y"] }] }] } }));
  assert.equal(m.hunks[0]!.file, "README.md");
  // A new file.
  feed(toolUse(t + 9, "tu5", "Write", { file_path: `${CWD}\\NEW.md`, content: "# New\nline\n" }));
  feed(toolResult(t + 10, "tu5", "created", { type: "create", filePath: `${CWD}\\NEW.md`, content: "# New\nline\n", structuredPatch: [] }));
  assert.equal(m.hunks[0]!.created, true);
  assert.deepEqual(m.hunks[0]!.lines, ["+# New", "+line"]);
  assert.equal(m.files.size, 3);
  feed(reply(t + 11, "Fixed it. All tests pass."));
  assert.equal(m.phase, "idle");
  assert.equal(m.note, "Fixed it. All tests pass.");
  assert.equal(m.model, "claude-opus-5-5");
  assert.equal(m.branch, "t3/demo");
  assert.equal(m.customTitle, "Fix the login form");
  // Interrupted by the user.
  feed(prompt(t + 12, "do more"));
  feed(toolUse(t + 13, "tu6", "Bash", { command: "sleep 100" }));
  feed({ ...base(t + 14), type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  assert.equal(m.phase, "stopped");
});

test("Claude Code edits without a structured patch still show, and long hunks are capped", () => {
  const m = newModel();
  feedClaude(m, toolUse(1, "e1", "Edit", { file_path: "C:\\x\\a.ts", old_string: "one", new_string: "two" }) as never);
  feedClaude(m, toolResult(2, "e1", "ok", "not an object" as never) as never);
  assert.deepEqual(m.hunks[0]!.lines, ["-one", "+two"]);
  const lines = Array.from({ length: 120 }, (_, i) => (i === 60 ? "+changed" : ` ctx ${i}`));
  feedClaude(m, toolUse(3, "e2", "Edit", { file_path: "C:\\x\\b.ts" }) as never);
  feedClaude(m, toolResult(4, "e2", "ok", { filePath: "C:\\x\\b.ts", structuredPatch: [{ oldStart: 1, newStart: 1, lines }] }) as never);
  assert.equal(m.hunks[0]!.lines.length, MAX_HUNK_LINES);
  assert.ok(m.hunks[0]!.lines.includes("+changed"), "the change stays in view");
  assert.equal(m.hunks[0]!.more, 120 - MAX_HUNK_LINES);
  for (let i = 0; i < 20; i++) {
    feedClaude(m, toolUse(10 + i, `m${i}`, "Edit", { file_path: `C:\\x\\f${i}.ts`, old_string: "a", new_string: "b" }) as never);
    feedClaude(m, toolResult(11 + i, `m${i}`, "ok", {}) as never);
  }
  assert.equal(m.hunks.length, MAX_HUNKS);
  assert.equal(m.hunks[0]!.file, "C:/x/f19.ts");
});

test("unknown or broken transcript lines are skipped", () => {
  assert.equal(parseLine("not json"), null);
  assert.equal(parseLine('{"type":"api-request","huge":1}'), null);
  const m = newModel();
  for (const e of [{ type: "user" }, { type: "assistant", message: { content: "text" } }, { type: "mystery", x: 1 }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "nope" }] } }]) {
    assert.doesNotThrow(() => feedClaude(m, e as never));
  }
});

test("a Codex rollout gives its commands with exit codes, file changes and turn state", () => {
  const m = newModel();
  const t = Date.parse("2026-11-22T10:00:00Z");
  const ev = (type: string, payload: object, dt = 0) => feedCodex(m, { timestamp: iso(t + dt), type, payload } as never);
  ev("session_meta", { id: "codex-thread-1", cwd: "C:\\Users\\dev\\.t3\\projects\\demo", originator: "T3 Code", git: { branch: "main" } });
  ev("turn_context", { model: "gpt-6.2-sol", cwd: "C:\\Users\\dev\\.t3\\projects\\demo" });
  ev("event_msg", { type: "task_started" });
  assert.equal(m.phase, "working");
  ev("event_msg", { type: "item_started", item: { type: "CommandExecution", id: "c1", command: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-Command", "npm run build"] } }, 1);
  assert.equal(m.commands[0]!.command, "npm run build");
  assert.equal(m.commands[0]!.status, "running");
  ev("event_msg", { type: "item_completed", item: { type: "CommandExecution", id: "c1", command: ["pwsh.exe", "-Command", "npm run build"], aggregated_output: "built\nerror TS2304\n", exit_code: 2, status: "completed" } }, 2);
  assert.equal(m.commands[0]!.status, "failed");
  assert.equal(m.commands[0]!.exitCode, 2);
  ev("event_msg", { type: "item_completed", item: { type: "FileChange", id: "f1", changes: [{ path: "src/a.ts", diff: "@@ -1,2 +1,2 @@\n-old\n+new\n ctx\n" }] } }, 3);
  assert.equal(m.hunks[0]!.file, "src/a.ts");
  assert.deepEqual(m.hunks[0]!.lines, ["-old", "+new", " ctx"]);
  ev("response_item", { type: "custom_tool_call", name: "apply_patch", call_id: "p1", input: "*** Begin Patch\n*** Add File: notes.md\n+hello\n*** End Patch" }, 4);
  assert.equal(m.hunks[0]!.file, "notes.md");
  assert.equal(m.hunks[0]!.created, true);
  ev("event_msg", { type: "task_complete", last_agent_message: "Build fixed." }, 5);
  assert.equal(m.phase, "idle");
  assert.equal(m.note, "Build fixed.");
  assert.equal(m.nativeId, "codex-thread-1");
  assert.equal(m.model, "gpt-6.2-sol");
  ev("event_msg", { type: "turn_aborted", reason: "interrupted" }, 6);
  assert.equal(m.phase, "stopped");
  assert.equal(commandText(["bash", "-lc", "ls -la"]), "ls -la");
  assert.equal(commandText(["git", "status"]), "git status");
});

test("unified diffs and apply_patch text parse into per-file hunks", () => {
  const diff = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -3,2 +3,3 @@\n a\n-b\n+c\n+d\ndiff --git a/y.ts b/y.ts\n--- /dev/null\n+++ b/y.ts\n@@ -0,0 +1 @@\n+new\n";
  const files = parseUnifiedDiff(diff);
  assert.deepEqual(files.map((f) => f.file), ["x.ts", "y.ts"]);
  assert.equal(files[0]!.hunks[0]!.oldStart, 3);
  assert.deepEqual(files[0]!.hunks[0]!.lines, [" a", "-b", "+c", "+d"]);
  const patch = parseApplyPatch("*** Begin Patch\n*** Update File: a.py\n@@ def f():\n-    return 1\n+    return 2\n*** Delete File: old.py\n*** End Patch");
  assert.equal(patch.length, 1);
  assert.equal(patch[0]!.file, "a.py");
  assert.deepEqual(patch[0]!.hunks[0]!.lines, ["-    return 1", "+    return 2"]);
});

test("project names, git shortstat and T3 lookups degrade gracefully", () => {
  assert.equal(projectOf("C:\\Users\\dev\\.t3\\worktrees\\jarvis\\t3-abc"), "jarvis");
  assert.equal(projectOf("C:\\Users\\dev\\.t3\\projects\\cube-timer"), "cube-timer");
  assert.equal(projectOf("C:\\code\\myapp\\"), "myapp");
  assert.equal(projectOf(undefined), undefined);
  assert.deepEqual(parseShortstat(" 3 files changed, 40 insertions(+), 12 deletions(-)\n"), { files: 3, added: 40, removed: 12 });
  assert.deepEqual(parseShortstat(" 1 file changed, 1 deletion(-)"), { files: 1, added: 0, removed: 1 });
  assert.equal(readT3Map(path.join(os.tmpdir(), "no-such-t3.sqlite")).size, 0);
  const dir = tmp();
  const notDb = path.join(dir, "statev2.sqlite");
  fs.writeFileSync(notDb, "this is not sqlite");
  assert.equal(readT3Map(notDb).size, 0, "a broken T3 database just gives no names");
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A fake home with one Claude sign-in folder, a subagent and a Codex rollout. */
function fixtureRoots(now: number) {
  const home = tmp();
  const projects = path.join(home, ".claude_second", "projects");
  const proj = path.join(projects, "C--Users-dev--t3-worktrees-demo-t3-0001");
  fs.mkdirSync(path.join(proj, "sess-1", "subagents"), { recursive: true });
  const main = path.join(proj, "sess-1.jsonl");
  fs.writeFileSync(
    main,
    jl(
      { type: "custom-title", customTitle: "Transcript title", sessionId: "sess-1" },
      prompt(now - 5000, "Build the thing"),
      toolUse(now - 4000, "a1", "Agent", { description: "Look around", prompt: "…" }),
    ),
  );
  const sub = path.join(proj, "sess-1", "subagents", "agent-x1.jsonl");
  fs.writeFileSync(sub, jl({ ...prompt(now - 3000, "Look around the code"), isSidechain: true }, toolUse(now - 2000, "s1", "Read", { file_path: `${CWD}\\a.ts` })));
  fs.writeFileSync(path.join(proj, "sess-1", "subagents", "agent-x1.meta.json"), JSON.stringify({ agentType: "Explore", description: "Look around" }));
  // An old, finished session: never shown.
  const old = path.join(proj, "sess-old.jsonl");
  fs.writeFileSync(old, jl(prompt(now - 3600_000, "old"), reply(now - 3599_000, "done")));
  const d = new Date(now);
  const codexDir = path.join(home, ".codex", "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  fs.mkdirSync(codexDir, { recursive: true });
  const rollout = path.join(codexDir, "rollout-2026-11-22T10-00-00-abc.jsonl");
  fs.writeFileSync(rollout, jl({ timestamp: iso(now - 1000), type: "session_meta", payload: { id: "codex-1", cwd: "C:\\code\\other" } }, { timestamp: iso(now - 900), type: "event_msg", payload: { type: "task_started" } }));
  const roots: Roots = { claude: [{ projects, account: "claude_second", signIn: "Claude 2" }], codex: [{ sessions: path.join(home, ".codex", "sessions") }] };
  return { home, roots, main, sub, rollout, old };
}

test("discovery finds recent sessions, subagents and rollouts, and classifies watcher paths", async () => {
  const now = Date.now();
  const fx = fixtureRoots(now);
  const found = await discover(fx.roots, now - 30 * 60_000, now);
  const kinds = found.map((f) => `${f.source}:${path.basename(f.file)}`).sort();
  assert.ok(kinds.includes("claude:sess-1.jsonl"));
  assert.ok(kinds.includes("subagent:agent-x1.jsonl"));
  assert.ok(kinds.includes("codex:rollout-2026-11-22T10-00-00-abc.jsonl"));
  const sub = found.find((f) => f.source === "subagent")!;
  assert.equal(sub.parentFile, fx.main);
  assert.equal(sub.account, "claude_second");
  assert.equal(sub.signIn, "Claude 2", "a subagent carries its sign-in");
  assert.equal((await classify(fx.sub, fx.roots))?.source, "subagent");
  assert.equal((await classify(fx.sub, fx.roots))?.signIn, "Claude 2");
  assert.equal((await classify(fx.rollout, fx.roots))?.source, "codex");
  assert.equal(await classify(path.join(fx.home, "elsewhere.jsonl"), fx.roots), null);
  fs.rmSync(fx.home, { recursive: true, force: true });
});

test("the wall shows working agents with T3 titles and parents, updates as they work, and lets finished ones go", async () => {
  let now = Date.now();
  const fx = fixtureRoots(now);
  const sent: AgentWallUpdate[] = [];
  const t3 = new Map<string, T3Info>([["sess-1", { threadId: "th-1", title: "Build: the thing", parentTitle: "Big project", parentThreadId: "th-0", project: "Demo", state: "working" }]]);
  const gitCalls: string[] = [];
  const wall = new AgentWall({
    log: createLogger("test"),
    alive: () => true,
    send: (_ids, u) => sent.push(u),
    roots: () => fx.roots,
    t3: () => t3,
    git: async (cwd) => {
      gitCalls.push(cwd);
      return { files: 2, added: 10, removed: 3 };
    },
    now: () => now,
    tickMs: 60_000,
    folderWatch: false,
  });
  const full = (await wall.watch("c1", true))!;
  assert.equal(full.full, true);
  const byTitle = new Map(full.agents.map((a) => [a.title, a]));
  const main = byTitle.get("Build: the thing");
  assert.ok(main, `titles: ${[...byTitle.keys()].join(", ")}`);
  assert.equal(main.state, "working");
  assert.equal(main.parentTitle, "Big project");
  assert.equal(main.project, "Demo");
  assert.equal(main.account, "claude_second");
  const sub = byTitle.get("Look around");
  assert.ok(sub, "the subagent has a tile titled by its task");
  assert.equal(sub.source, "subagent");
  assert.equal(sub.parentId, main.id);
  assert.equal(sub.parentTitle, "Build: the thing");
  assert.equal(main.signIn, "Claude 2");
  assert.equal(sub.signIn, "Claude 2");
  const codex = full.agents.find((a) => a.source === "codex");
  assert.ok(codex && codex.state === "working" && codex.project === "other");
  assert.ok(main.family && main.family === sub.family, "a subagent is in its parent's family");
  assert.notEqual(codex.family, main.family);
  assert.equal(codex.signIn, undefined, "one Codex sign-in needs no name");
  assert.equal(full.agents.length, 3, "the old finished session isn't shown");
  assert.deepEqual(full.order.length, 3);

  // The main agent edits a file: the next tick sends only that agent.
  sent.length = 0;
  now += 1000;
  fs.appendFileSync(fx.main, jl(toolUse(now, "e1", "Edit", { file_path: `${CWD}\\x.ts` }), toolResult(now, "e1", "ok", { filePath: `${CWD}\\x.ts`, structuredPatch: [{ oldStart: 1, newStart: 1, lines: ["-a", "+b"] }] })));
  await wall.tickNow();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.agents.map((a) => a.id), [main.id]);
  assert.equal(sent[0]!.agents[0]!.hunks[0]!.file, "x.ts");
  // Nothing new: nothing sent.
  sent.length = 0;
  now += 1000;
  await wall.tickNow();
  assert.equal(sent.length, 0);
  // Checkout stats arrive once git has run.
  await new Promise((r) => setTimeout(r, 10));
  now += 1000;
  await wall.tickNow();
  assert.ok(gitCalls.length >= 1);
  const latestMain = [full, ...sent].flatMap((u) => u.agents).filter((a) => a.id === main.id).at(-1);
  assert.deepEqual(latestMain?.checkout, { files: 2, added: 10, removed: 3 });

  // The subagent finishes: its tile says so, then leaves after LINGER_MS.
  fs.writeFileSync(path.join(path.dirname(fx.sub), "agent-x1.meta.json"), JSON.stringify({ description: "Look around", finished: true }));
  now += 1000;
  await wall.tickNow();
  const done = sent.flatMap((u) => u.agents).filter((a) => a.id === sub.id).at(-1);
  assert.equal(done?.state, "finished");
  now += LINGER_MS + 1000;
  sent.length = 0;
  await wall.tickNow();
  assert.ok(sent.some((u) => u.gone.includes(sub.id)));
  assert.ok(!sent.at(-1)!.order.includes(sub.id));

  // T3 says the main thread's run failed.
  t3.set("sess-1", { ...t3.get("sess-1")!, state: "failed" });
  now += 10_000;
  await wall.tickNow();
  assert.equal(sent.flatMap((u) => u.agents).filter((a) => a.id === main.id).at(-1)?.state, "failed");

  // Closing the wall stops everything.
  await wall.watch("c1", false);
  assert.equal(wall.watching, 0);
  assert.equal(wall.trackedCount, 0);
  fs.rmSync(fx.home, { recursive: true, force: true });
});

test("the wall shows at most MAX_TILES tiles and counts the rest", async () => {
  const now = Date.now();
  const home = tmp();
  const projects = path.join(home, ".claude", "projects", "p");
  fs.mkdirSync(projects, { recursive: true });
  for (let i = 0; i < MAX_TILES + 3; i++) fs.writeFileSync(path.join(projects, `s${i}.jsonl`), jl(prompt(now - 1000 + i, `task ${i}`)));
  const wall = new AgentWall({ log: createLogger("test"), alive: () => true, send: () => {}, roots: () => ({ claude: [{ projects: path.dirname(projects) }], codex: [] }), t3: () => new Map(), git: async () => null, now: () => now, folderWatch: false });
  const full = (await wall.watch("c", true))!;
  assert.equal(full.order.length, MAX_TILES);
  assert.equal(full.more, 3);
  wall.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("the wall's data reaches the local desktop app only; the tool only opens or closes its window", async () => {
  const handlers = new Map<string, (p: unknown, c: unknown) => unknown>();
  const emitted: { ev: string; data: unknown; to: string[] }[] = [];
  const clients = new Map<string, { id: string; auth: "local" | "device"; device: { kind: string } }>([
    ["desk", { id: "desk", auth: "local", device: { kind: "desktop" } }],
    ["phone", { id: "phone", auth: "device", device: { kind: "android" } }],
    ["laptop", { id: "laptop", auth: "device", device: { kind: "pc" } }],
  ]);
  const hub = {
    clients,
    rpc: (m: string, h: (p: unknown, c: unknown) => unknown) => handlers.set(m, h),
    emitTo: (c: { id: string }, ev: string, data: unknown) => emitted.push({ ev, data, to: [c.id] }),
    emit: (ev: string, data: unknown, filter?: (c: unknown) => boolean) => emitted.push({ ev, data, to: [...clients.values()].filter((c) => !filter || filter(c)).map((c) => c.id) }),
    hasDesktopClient: () => [...clients.values()].some((c) => c.auth === "local"),
  };
  const home = tmp();
  const { tool, wall } = registerAgentWall(hub as never, createLogger("test"), { roots: () => ({ claude: [], codex: [] }), t3: () => new Map(), folderWatch: false });
  const watch = handlers.get("agentwall.watch")!;
  await assert.rejects(async () => watch({ on: true }, clients.get("phone")), /Only the desktop app/);
  await assert.rejects(async () => watch({ on: true }, clients.get("laptop")), /Only the desktop app/);
  assert.equal(wall.watching, 0);
  const r = (await watch({ on: true }, clients.get("desk"))) as AgentWallUpdate;
  assert.equal(r.full, true);
  assert.equal(wall.watching, 1);
  // A phone that somehow asked to watch is never sent anything: only local watchers get updates.
  (wall as unknown as { watchers: Set<string> }).watchers.add("phone");
  await wall.tickNow();
  for (const e of emitted.filter((x) => x.ev === "agentwall.update")) assert.deepEqual(e.to, ["desk"]);
  assert.ok(!(wall as unknown as { watchers: Set<string> }).watchers.has("phone"), "non-local watchers are dropped");

  // The tool (callable from a phone's chat) opens the window on the PC and returns no wall data.
  assert.equal(tool.name, "agent_wall");
  assert.equal(tool.risk, "safe");
  const out = (await tool.run({ action: "open" }, {} as never)) as { text: string };
  const ev = emitted.find((e) => e.ev === "agentwall.window")!;
  assert.deepEqual(ev.data, { open: true });
  assert.deepEqual(ev.to, ["desk"], "only the desktop app is asked to open it");
  assert.match(out.text, /open on the PC/);
  await tool.run({ action: "close" }, {} as never);
  assert.deepEqual(emitted.filter((e) => e.ev === "agentwall.window").at(-1)!.data, { open: false });
  clients.delete("desk");
  assert.match(((await tool.run({ action: "open" }, {} as never)) as { text: string }).text, /isn't running/);
  wall.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

/** A fake home with sign-in folders (each with transcripts) and, optionally, T3 Code's settings. The real
 *  CLAUDE_CONFIG_DIR and CODEX_HOME (set when the tests run inside an agent) would point outside it. */
function signInHome(dirs: string[], instances?: (home: string) => Record<string, object>) {
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  const home = tmp();
  for (const d of dirs) fs.mkdirSync(path.join(home, d), { recursive: true });
  const settings = path.join(home, ".t3", "userdata", "settings.json");
  if (instances) {
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ providerInstances: instances(home), other: { x: 1 } }));
  }
  return { home, settings };
}
const labels = (r: Roots) => ({
  claude: r.claude.map((c) => `${path.basename(path.dirname(c.projects))}=${c.signIn ?? "-"}`),
  codex: r.codex.map((c) => `${path.basename(path.dirname(c.sessions))}=${c.signIn ?? "-"}`),
});

test("sign-ins are named as T3 Code names them, including folders kept anywhere; disabled ones are left out", () => {
  const { home, settings } = signInHome([".claude/projects", ".claude_second/projects", "elsewhere/work/projects", "old-claude/projects", ".codex/sessions", "codex-b/sessions"], (h) => ({
    claudeAgent: { driver: "claudeAgent", displayName: "Claude 1" },
    claudeAgent_2: { driver: "claudeAgent", displayName: "Old default", enabled: false },
    claudeAgent_claude_2: { driver: "claudeAgent", displayName: "Claude 2", enabled: true, config: { homePath: path.join(h, ".claude_second") } },
    claudeAgent_work: { driver: "claudeAgent", displayName: "Work", enabled: true, config: { homePath: path.join(h, "elsewhere", "work") } },
    claudeAgent_old: { driver: "claudeAgent", displayName: "Retired", enabled: false, config: { homePath: path.join(h, "old-claude") } },
    codex: { driver: "codex", displayName: "Codex" },
    codex_b: { driver: "codex", displayName: "Codex B", config: { homePath: path.join(h, "codex-b") } },
    antigravity: { driver: "antigravity", displayName: "Antigravity" },
  }));
  const ins = readT3SignIns(settings, home);
  assert.deepEqual(
    ins.map((s) => `${s.tool}:${s.label}`),
    ["claude:Claude 1", "claude:Claude 2", "claude:Work", "codex:Codex", "codex:Codex B"],
    "disabled instances and other tools are left out",
  );
  assert.deepEqual(labels(defaultRoots(home, settings)), {
    claude: [".claude=Claude 1", ".claude_second=Claude 2", "work=Work"],
    codex: [".codex=Codex", "codex-b=Codex B"],
  });
  fs.rmSync(home, { recursive: true, force: true });
});

test("without T3 Code, sign-ins get tidy names, and a lone sign-in gets none", () => {
  const two = signInHome([".claude/projects", ".claude_second/projects", ".claude-server-commander", ".codex/sessions"]);
  assert.deepEqual(labels(defaultRoots(two.home, two.settings)), { claude: [".claude=Claude", ".claude_second=Claude second"], codex: [".codex=-"] });
  fs.rmSync(two.home, { recursive: true, force: true });
  const one = signInHome([".claude/projects"], () => ({ claudeAgent: { driver: "claudeAgent", displayName: "Claude 1" } }));
  assert.deepEqual(labels(defaultRoots(one.home, one.settings)), { claude: [".claude=-"], codex: [] });
  fs.rmSync(one.home, { recursive: true, force: true });
  // A broken settings file is the same as none.
  const bad = signInHome([".claude/projects", ".claude-work/projects"], () => ({}));
  fs.writeFileSync(bad.settings, "{ not json");
  assert.deepEqual(labels(defaultRoots(bad.home, bad.settings)), { claude: [".claude=Claude", ".claude-work=Claude work"], codex: [] });
  fs.rmSync(bad.home, { recursive: true, force: true });
  assert.equal(fallbackLabel("claude", path.join("D:", "keys", "my_claude-2"), path.join("C:", "home")), "My claude 2");
});

test("a new tile goes next to its family; tiles already up keep their order", () => {
  const fam: Record<string, string> = { a: "A", b: "B", a1: "A", a2: "A", c: "C" };
  const f = (id: string) => fam[id];
  let order = ["a", "b"];
  order = placeTile(order, "a1", "A", f);
  assert.deepEqual(order, ["a", "a1", "b"]);
  order = placeTile(order, "a2", "A", f);
  assert.deepEqual(order, ["a", "a1", "a2", "b"]);
  order = placeTile(order, "c", "C", f);
  assert.deepEqual(order, ["a", "a1", "a2", "b", "c"]);
  assert.deepEqual(placeTile(["b"], "a1", "A", f), ["b", "a1"], "with no family up, at the end");
});

test("the wall places subagents and delegated threads next to their family", async () => {
  let now = Date.now();
  const home = tmp();
  const projects = path.join(home, ".claude", "projects");
  const proj = path.join(projects, "p");
  fs.mkdirSync(path.join(proj, "s0", "subagents"), { recursive: true });
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(proj, `s${i}.jsonl`), jl(prompt(now - 5000 + i * 100, `task ${i}`)));
  const t3 = new Map<string, T3Info>([
    ["s1", { threadId: "th-1", title: "Thread one", rootThreadId: "th-1", state: "working" }],
    ["s2", { threadId: "th-2", title: "Delegated", parentThreadId: "th-1", parentTitle: "Thread one", rootThreadId: "th-1", state: "working" }],
  ]);
  const sent: AgentWallUpdate[] = [];
  const wall = new AgentWall({ log: createLogger("test"), alive: () => true, send: (_i, u) => sent.push(u), roots: () => ({ claude: [{ projects }], codex: [] }), t3: () => t3, git: async () => null, now: () => now, folderWatch: false });
  const full = (await wall.watch("c", true))!;
  const id = (title: string) => full.agents.find((a) => a.title === title)!.id;
  const [s0, s1, s2] = [id("task 0"), id("Thread one"), id("Delegated")];
  assert.deepEqual(full.order, [s0, s1, s2]);
  const fams = new Map(full.agents.map((a) => [a.id, a.family]));
  assert.equal(fams.get(s1), fams.get(s2), "a delegated thread is in its parent thread's family");
  assert.notEqual(fams.get(s0), fams.get(s1));
  // Two subagents of s0 start: they go right after s0, before s1's family.
  now += 1000;
  for (const k of ["x1", "x2"]) fs.writeFileSync(path.join(proj, "s0", "subagents", `agent-${k}.jsonl`), jl({ ...prompt(now + (k === "x2" ? 10 : 0), `sub ${k}`), isSidechain: true }));
  fs.appendFileSync(path.join(proj, "s0.jsonl"), jl(toolUse(now, "a1", "Agent", { description: "x", prompt: "…" })));
  now += 6000; // past the listing interval
  await wall.tickNow();
  const order = sent.at(-1)!.order;
  const subs = sent.flatMap((u) => u.agents).filter((a) => a.source === "subagent");
  assert.equal(subs.length, 2);
  assert.ok(subs.every((a) => a.family === fams.get(s0)));
  assert.equal(order.length, 5);
  assert.deepEqual([order[0], order[3], order[4]], [s0, s1, s2]);
  assert.deepEqual(new Set(order.slice(1, 3)), new Set(subs.map((a) => a.id)));
  wall.stop();
  fs.rmSync(home, { recursive: true, force: true });
});
