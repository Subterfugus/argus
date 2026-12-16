/**
 * Agent wall data for the mock core: up to 12 made-up coding agents (synthetic code, nobody's real work) that
 * keep editing and running commands while a client watches, like the real core's agentwall.update stream.
 * Used by mock-core.mjs:
 *   rpc agentwall.watch {on}                 → a full update; then changes every second while watched
 *   GET /mock/wall?n=4[&live=0][&bare=1]     how many agents work (0 = the empty state); live=0 freezes them;
 *                                            bare=i: agent i has made no edits yet (its pane is all terminal)
 *   GET /mock/wall/finish?i=0[&failed=1]     agent i finishes (its tile says so for a few seconds, then leaves)
 *   GET /mock/wall/open?open=1               the core asks the app to open (or close) the wall window
 * Two Claude sign-ins ("Claude 1", "Claude 2") and one Codex; the sync-conflict session has four Haiku subagents
 * and the CSV export thread delegated the release notes, so the first nine panes hold two families.
 */

const T0 = Date.now();
const min = 60_000;

const AGENTS = [
  {
    title: "Add CSV export to the reports page",
    project: "atlas",
    branch: "t3/csv-export",
    model: "claude-opus-5-5",
    source: "claude",
    signIn: "Claude 1",
    parentTitle: "Reports overhaul",
    file: "src/reports/export.ts",
    code: [
      ["ctx", "import type { Report, Row } from './types';"],
      ["ctx", ""],
      ["del", "export function toCsv(rows: Row[]): string {"],
      ["add", "/** Quotes a cell when it holds a comma, a quote or a line break (RFC 4180). */"],
      ["add", "function cell(v: unknown): string {"],
      ["add", "  const s = v == null ? '' : String(v);"],
      ["add", "  return /[\",\\n]/.test(s) ? `\"${s.replace(/\"/g, '\"\"')}\"` : s;"],
      ["add", "}"],
      ["add", ""],
      ["add", "export function toCsv(report: Report, rows: Row[]): string {"],
      ["ctx", "  const head = report.columns.map((c) => c.label);"],
      ["del", "  return [head, ...rows.map((r) => r.values)].map((l) => l.join(',')).join('\\n');"],
      ["add", "  const body = rows.map((r) => report.columns.map((c) => cell(r.values[c.key])).join(','));"],
      ["add", "  return [head.map(cell).join(','), ...body].join('\\r\\n') + '\\r\\n';"],
      ["ctx", "}"],
    ],
    cmd: { description: "Run the export tests", command: "npm test -- reports/export", ok: ["✔ quotes cells with commas (2ms)", "✔ keeps unicode (1ms)", "✔ ends with CRLF (0ms)", "ℹ tests 14  pass 14  fail 0"], fail: ["✖ quotes cells with commas", "  AssertionError: expected 'a,\"b,c\"' to equal 'a,b,c'", "ℹ tests 14  pass 13  fail 1"] },
  },
  {
    title: "Fix the sync conflict when two devices edit a note",
    project: "notebook",
    branch: "t3/sync-conflicts",
    model: "claude-opus-5-5",
    source: "claude",
    signIn: "Claude 2",
    file: "server/src/sync/merge.rs",
    code: [
      ["ctx", "impl Merge for Note {"],
      ["ctx", "    fn merge(&self, other: &Note) -> Result<Note, MergeError> {"],
      ["del", "        if self.updated_at > other.updated_at { return Ok(self.clone()); }"],
      ["add", "        // Same base revision: three-way merge the bodies instead of last write wins."],
      ["add", "        if self.base_rev == other.base_rev {"],
      ["add", "            let body = diff3(&self.base_body, &self.body, &other.body)?;"],
      ["add", "            return Ok(Note { body, rev: self.rev.max(other.rev) + 1, ..self.clone() });"],
      ["add", "        }"],
      ["ctx", "        Ok(if self.rev >= other.rev { self.clone() } else { other.clone() })"],
      ["ctx", "    }"],
      ["ctx", "}"],
    ],
    cmd: { description: "Run the sync tests", command: "cargo test -p server sync::", ok: ["running 9 tests", "test sync::merge::concurrent_edits ... ok", "test sync::merge::same_base ... ok", "test result: ok. 9 passed; 0 failed"], fail: ["test sync::merge::same_base ... FAILED", "thread 'same_base' panicked at server/src/sync/merge.rs:41", "test result: FAILED. 8 passed; 1 failed"] },
  },
  {
    title: "Look for every place that reads the old config file",
    project: "notebook",
    model: "claude-haiku-5-5",
    source: "subagent",
    parentIndex: 1,
    file: "server/src/config.rs",
    code: [
      ["ctx", "pub fn load() -> Config {"],
      ["del", "    let path = home().join(\".notebook.toml\");"],
      ["add", "    let path = config_dir().join(\"notebook\").join(\"config.toml\");"],
      ["ctx", "    read_toml(&path).unwrap_or_default()"],
      ["ctx", "}"],
    ],
    cmd: { description: "Search for the old path", command: "rg -n \"notebook.toml\" --type rust", ok: ["server/src/config.rs:12:    home().join(\".notebook.toml\")", "server/src/migrate.rs:30:// .notebook.toml (before 2.0)"], fail: [] },
  },
  {
    title: "Make the settings screen work with large fonts",
    project: "harbor-android",
    branch: "t3/large-fonts",
    model: "gpt-6.2-sol",
    source: "codex",
    file: "app/src/main/java/dev/harbor/settings/SettingsScreen.kt",
    code: [
      ["ctx", "@Composable"],
      ["ctx", "fun SettingRow(title: String, value: String, onClick: () -> Unit) {"],
      ["del", "    Row(Modifier.height(56.dp).clickable(onClick = onClick)) {"],
      ["add", "    Row(Modifier.heightIn(min = 56.dp).clickable(onClick = onClick).padding(vertical = 8.dp)) {"],
      ["ctx", "        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)"],
      ["add", "        Spacer(Modifier.width(12.dp))"],
      ["ctx", "        Text(value, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2)"],
      ["ctx", "    }"],
      ["ctx", "}"],
    ],
    cmd: { description: "Build and run the UI tests", command: "./gradlew :app:testDebugUnitTest", ok: ["> Task :app:testDebugUnitTest", "SettingsScreenTest > largeFontsWrap PASSED", "BUILD SUCCESSFUL in 41s"], fail: ["SettingsScreenTest > largeFontsWrap FAILED", "    java.lang.AssertionError at SettingsScreenTest.kt:58", "BUILD FAILED in 39s"] },
  },
  {
    title: "Find every caller of Note::merge",
    project: "notebook",
    model: "claude-haiku-5-5",
    source: "subagent",
    parentIndex: 1,
    file: "server/src/sync/apply.rs",
    code: [
      ["ctx", "fn apply_remote(local: &Note, remote: &Note) -> Result<Note, SyncError> {"],
      ["del", "    Ok(local.merge(remote).unwrap_or_else(|_| remote.clone()))"],
      ["add", "    local.merge(remote).map_err(SyncError::Conflict)"],
      ["ctx", "}"],
    ],
    cmd: { description: "Search for merge calls", command: "rg -n \"\.merge\(\" server/src", ok: ["server/src/sync/apply.rs:18:    local.merge(remote)", "server/src/sync/queue.rs:52:        note.merge(&incoming)?"], fail: [] },
  },
  {
    title: "Write a test for two devices editing at once",
    project: "notebook",
    model: "claude-haiku-5-5",
    source: "subagent",
    parentIndex: 1,
    file: "server/tests/sync_two_devices.rs",
    code: [
      ["add", "#[test]"],
      ["add", "fn two_devices_same_base() {"],
      ["add", "    let base = note(&[\"a\", \"b\", \"c\"]);"],
      ["add", "    let left = edit(&base, 0, \"A\");"],
      ["add", "    let right = edit(&base, 2, \"C\");"],
      ["add", "    assert_eq!(left.merge(&right).unwrap().lines(), [\"A\", \"b\", \"C\"]);"],
      ["add", "}"],
    ],
    cmd: { description: "Run the new test", command: "cargo test -p server two_devices", ok: ["test two_devices_same_base ... ok", "test result: ok. 1 passed; 0 failed"], fail: [] },
  },
  {
    title: "Read how the server stores revisions",
    project: "notebook",
    model: "claude-haiku-5-5",
    source: "subagent",
    parentIndex: 1,
    file: "server/src/store/revisions.rs",
    code: [
      ["ctx", "pub struct Revision {"],
      ["ctx", "    pub rev: u64,"],
      ["add", "    /// The body this revision was edited from (kept for three-way merges)."],
      ["add", "    pub base_body: String,"],
      ["ctx", "}"],
    ],
    cmd: { description: "List the revision columns", command: "sqlite3 dev.db \".schema revisions\"", ok: ["CREATE TABLE revisions (note_id TEXT, rev INTEGER, body TEXT, base_body TEXT);"], fail: [] },
  },
  {
    title: "Speed up the search index rebuild",
    project: "atlas",
    branch: "t3/index-speed",
    model: "claude-sonnet-5-5",
    source: "claude",
    signIn: "Claude 1",
    file: "workers/indexer.py",
    code: [
      ["ctx", "def rebuild(db, batch_size=500):"],
      ["del", "    for doc in db.documents():"],
      ["del", "        index.add(tokenize(doc.body), doc.id)"],
      ["add", "    # Tokenize in parallel; the index itself is single-writer."],
      ["add", "    with ProcessPoolExecutor() as pool:"],
      ["add", "        for batch in chunks(db.documents(), batch_size):"],
      ["add", "            for doc_id, tokens in pool.map(tokenize_doc, batch):"],
      ["add", "                index.add(tokens, doc_id)"],
      ["ctx", "    index.commit()"],
    ],
    cmd: { description: "Time the rebuild", command: "python -m workers.bench --docs 20000", ok: ["rebuild: 20000 docs in 6.8 s (was 31.2 s)", "index size: 48.1 MB"], fail: [] },
  },
  {
    title: "Write release notes for 3.2",
    project: "atlas",
    model: "claude-haiku-5-5",
    source: "claude",
    signIn: "Claude 1",
    parentIndex: 0,
    file: "CHANGELOG.md",
    code: [
      ["ctx", "# Changelog"],
      ["ctx", ""],
      ["add", "## 3.2"],
      ["add", ""],
      ["add", "- Settings read well with the largest font sizes."],
      ["add", "- Offline notes sync as soon as you are back online."],
    ],
    cmd: { description: "Check the links", command: "npx markdown-link-check CHANGELOG.md", ok: ["[✓] https://example.com/harbor/3.2", "2 links checked."], fail: [] },
  },
  {
    title: "Tidy the dashboard grid on narrow windows",
    project: "atlas",
    branch: "t3/grid-narrow",
    model: "claude-opus-5-5",
    source: "claude",
    signIn: "Claude 2",
    file: "web/src/styles/dashboard.css",
    code: [
      ["ctx", ".dashboard-grid {"],
      ["del", "  grid-template-columns: repeat(3, 1fr);"],
      ["add", "  grid-template-columns: repeat(auto-fill, minmax(18rem, 1fr));"],
      ["ctx", "  gap: 16px;"],
      ["ctx", "}"],
    ],
    cmd: { description: "Lint the styles", command: "npm run lint:css", ok: ["0 problems"], fail: [] },
  },
  {
    title: "Migrate the user table to UUID keys",
    project: "notebook",
    branch: "t3/uuid-keys",
    model: "gpt-6.2-terra",
    source: "codex",
    file: "server/migrations/0042_uuid_users.sql",
    code: [
      ["add", "ALTER TABLE users ADD COLUMN uid UUID NOT NULL DEFAULT gen_random_uuid();"],
      ["add", "UPDATE notes SET owner_uid = users.uid FROM users WHERE notes.owner_id = users.id;"],
      ["add", "CREATE UNIQUE INDEX users_uid ON users (uid);"],
    ],
    cmd: { description: "Apply the migration to the test database", command: "sqlx migrate run --database-url $TEST_DB", ok: ["Applied 42/migrate uuid users (118ms)"], fail: [] },
  },
  {
    title: "Check the onboarding copy for typos",
    project: "harbor-android",
    model: "claude-haiku-5-5",
    source: "subagent",
    parentIndex: 9,
    file: "app/src/main/res/values/strings.xml",
    code: [
      ["ctx", "<resources>"],
      ["del", "    <string name=\"welcome_body\">Your notes, everywhere you are, allways in sync.</string>"],
      ["add", "    <string name=\"welcome_body\">Your notes, everywhere you are, always in sync.</string>"],
      ["ctx", "</resources>"],
    ],
    cmd: { description: "Spell-check the strings", command: "npx cspell \"app/src/main/res/values/*.xml\"", ok: ["CSpell: Files checked: 3, Issues found: 0"], fail: [] },
  },
  ...Array.from({ length: 3 }, (_, i) => ({
    title: `Profile the image cache (${i + 1})`,
    project: "atlas",
    model: "claude-sonnet-5-5",
    source: "claude",
    signIn: "Claude 1",
    file: "web/src/cache.ts",
    code: [["add", `export const MAX_ENTRIES = ${200 + i * 50};`]],
    cmd: { description: "Run the benchmark", command: "npm run bench", ok: ["cache hit rate 94%"], fail: [] },
  })),
];

const P = { ctx: " ", add: "+", del: "-" };

export function createWallMock({ emit }) {
  let count = 4;
  let live = true;
  let bare = -1;
  /** Per agent index: how far its edit has got, its state, its finish time. */
  const st = AGENTS.map(() => ({ step: 0, rev: 1, state: "working", doneAt: 0, cmdRuns: 0, failed: false }));
  const watchers = new Set();
  let timer = null;

  const id = (i) => `mock-agent-${i}`;
  /** A subagent and a delegated thread belong to their parent's family, and carry its sign-in. */
  const familyOf = (i) => (AGENTS[i].parentIndex !== undefined ? familyOf(AGENTS[i].parentIndex) : i);
  const signInOf = (i) => AGENTS[i].signIn ?? (AGENTS[i].parentIndex !== undefined ? signInOf(AGENTS[i].parentIndex) : undefined);
  function view(i) {
    const a = AGENTS[i];
    const s = st[i];
    const shown = Math.min(a.code.length, Math.max(3, s.step + 4));
    const lines = a.code.slice(0, shown).map(([k, t]) => P[k] + t);
    const added = lines.filter((l) => l[0] === "+").length;
    const removed = lines.filter((l) => l[0] === "-").length;
    const at = T0 - (12 - i) * min + s.step * 1000;
    const older = {
      id: `${id(i)}-c0`,
      command: "git status --short",
      description: "See what changed",
      output: [" M " + a.file],
      status: "ok",
      exitCode: 0,
      at: at - 2 * min,
    };
    const running = s.state === "working" && s.cmdRuns % 3 === 2;
    const cmd = {
      id: `${id(i)}-c${s.cmdRuns + 1}`,
      command: a.cmd.command,
      description: a.cmd.description,
      output: running ? [] : s.failed && a.cmd.fail.length ? a.cmd.fail : a.cmd.ok,
      status: running ? "running" : s.failed && a.cmd.fail.length ? "failed" : "ok",
      ...(running ? {} : { exitCode: s.failed && a.cmd.fail.length ? 1 : 0 }),
      at,
    };
    const parent = a.parentIndex !== undefined ? AGENTS[a.parentIndex] : null;
    const second = i === 2 ? { id: `${id(i)}-h1`, file: a.file, oldStart: 40, newStart: 40, lines: [" // Paths", "-const LEGACY = true;", "+const LEGACY = false;"], at: at - min } : {
      id: `${id(i)}-h1`,
      file: "README.md",
      oldStart: 18,
      newStart: 18,
      lines: [" ## Development", "-Run `npm start`.", "+Run `npm run dev`, then open http://localhost:5173."],
      at: at - min,
    };
    return {
      id: id(i),
      source: a.source,
      title: a.title,
      ...(parent ? { parentId: id(a.parentIndex), parentTitle: parent.title } : a.parentTitle ? { parentTitle: a.parentTitle } : {}),
      project: a.project,
      ...(a.branch ? { branch: a.branch } : {}),
      model: a.model,
      ...(signInOf(i) ? { signIn: signInOf(i) } : {}),
      family: `fam-${familyOf(i)}`,
      state: s.state,
      startedAt: T0 - (14 + i * 3) * min,
      updatedAt: Date.now(),
      ...(s.state === "working" ? { activity: running ? a.cmd.description : `Editing ${a.file.split("/").slice(-2).join("/")}` } : {}),
      note: s.state === "working" ? undefined : s.state === "failed" ? "The tests still fail; stopping here." : "Done: all tests pass.",
      hunks: i === bare ? [] : [{ id: `${id(i)}-h0`, file: a.file, oldStart: 12, newStart: 12, lines, at }, ...(i % 2 === 0 ? [second] : [])],
      commands: [cmd, older],
      edits: i === bare ? { files: 0, added: 0, removed: 0 } : { files: i % 2 === 0 ? 2 : 1, added: added + (i % 2 ? 0 : 1), removed: removed + (i % 2 ? 0 : 1) },
      ...(i % 3 !== 2 ? { checkout: { files: 3 + i, added: 40 + i * 13, removed: 7 + i * 3 } } : {}),
      rev: s.rev,
    };
  }
  const order = () => {
    const up = st.map((_, i) => i).filter((i) => i < count && st[i].state !== "gone");
    const first = new Map();
    for (const i of up) if (!first.has(familyOf(i))) first.set(familyOf(i), first.size);
    return up.sort((a, b) => first.get(familyOf(a)) - first.get(familyOf(b)) || a - b).slice(0, 9);
  };
  const update = (agents, full = false, gone = []) => ({ agents, gone, order: order().map(id), more: Math.max(0, Math.min(count, AGENTS.length) - 9), full, at: Date.now() });
  const all = () => update(order().map(view), true);
  const send = (u) => {
    for (const ws of watchers) emit(ws, "agentwall.update", u);
  };

  function tick() {
    if (!live) return;
    const changed = [];
    for (const i of order()) {
      const s = st[i];
      if (s.state !== "working") continue;
      // Each agent moves at its own pace.
      if ((Date.now() / 1000 + i) % (2 + (i % 3)) >= 1) continue;
      if (s.step + 4 < AGENTS[i].code.length) s.step++;
      else s.cmdRuns++;
      s.rev++;
      changed.push(view(i));
    }
    const gone = [];
    for (const i of st.keys()) {
      const s = st[i];
      if ((s.state === "finished" || s.state === "failed") && Date.now() - s.doneAt > 6000) {
        s.state = "gone";
        gone.push(id(i));
      }
    }
    if (changed.length || gone.length) send(update(changed, false, gone));
  }

  return {
    watch(ws, on) {
      if (!on) {
        watchers.delete(ws);
        if (!watchers.size) {
          clearInterval(timer);
          timer = null;
        }
        return null;
      }
      watchers.add(ws);
      if (!timer) timer = setInterval(tick, 1000);
      return all();
    },
    drop(ws) {
      watchers.delete(ws);
    },
    setCount(n, isLive, bareIndex = -1) {
      count = Math.max(0, Math.min(AGENTS.length, n));
      live = isLive;
      bare = bareIndex;
      for (const s of st) Object.assign(s, { state: "working", doneAt: 0, failed: false, step: live ? 0 : 99, cmdRuns: 0 });
      send(all());
      return { count };
    },
    finish(i, failed) {
      const s = st[i];
      if (!s) return { ok: false };
      s.state = failed ? "failed" : "finished";
      s.failed = failed;
      s.doneAt = Date.now();
      s.rev++;
      send(update([view(i)]));
      return { ok: true };
    },
  };
}
