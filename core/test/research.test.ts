import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { CardVisual, TableVisual, ToolCallView } from "@jarvis/protocol";
import { Db } from "../src/db.ts";
import { ErrandService, REPORT_PROMPT, COMPARE_PROMPT, errandTool, type ErrandBrain, type ErrandRun } from "../src/errands.ts";
import { compareTable, defaultResearchDir, insideDir, listReports, parseMarkdownTable, parseSources, reportCard, researchDir, researchTools, saveReport, slug } from "../src/research.ts";
import { setKnownFolders } from "../src/util/knownfolders.ts";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const COMPARE = `READY: kettle comparison | the Example K2 is the best value at $39

| Kettle | Price | Capacity | Source |
|---|---:|---|---|
| **Example K2** | $39 | 1.7 L | [1] |
| Sample Boil Pro | $59 | 1.5 L | [2] |
| Demo Quick | $25 | 1.0 L | [3] |

The Example K2 is the best value [1]; the Boil Pro is quieter [2].

## Sources:
1. Example K2 review — https://example.com/k2
2. [Boil Pro listing](https://shop.example.com/boil-pro)
3. https://example.org/demo-quick`;

const tmp = () => tempDir("jarvis-research-");

test("parseMarkdownTable / parseSources / compareTable: the comparison becomes a show_table widget with its sources", () => {
  const t = parseMarkdownTable(COMPARE)!;
  assert.deepEqual(t.columns, ["Kettle", "Price", "Capacity", "Source"]);
  assert.deepEqual(t.rows[0], ["Example K2", "$39", "1.7 L", "[1]"], "bold is dropped");
  assert.equal(t.rows.length, 3);
  assert.deepEqual(parseSources(COMPARE).map((s) => [s.n, s.url]), [
    [1, "https://example.com/k2"],
    [2, "https://shop.example.com/boil-pro"],
    [3, "https://example.org/demo-quick"],
  ]);
  assert.equal(parseSources(COMPARE)[1]!.label, "Boil Pro listing");
  const v = compareTable(COMPARE, "Kettles") as TableVisual;
  assert.equal(v.kind, "table");
  assert.equal(v.title, "Kettles");
  assert.equal(v.caption, "Sources: [1] example.com, [2] shop.example.com, [3] example.org");
  assert.equal(compareTable("no table here"), null);
});

test("saveReport: dated name, never overwrites, a header with the request; only .md inside the folder opens", () => {
  const dir = path.join(tmp(), "Research");
  const now = Date.parse("2026-11-22T12:00:00");
  const a = saveReport(dir, { title: "Best kettles under $60!", markdown: "# Ignored heading\n\nBody [1].\n\nSources:\n1. https://example.com", task: "compare kettles", model: "Claude Sonnet 5.5", now });
  const b = saveReport(dir, { title: "Best kettles under $60!", markdown: "Second.", now });
  assert.equal(a.name, "2026-11-22 best-kettles-under-60.md");
  assert.equal(b.name, "2026-11-22 best-kettles-under-60-2.md");
  const text = fs.readFileSync(a.path, "utf8");
  assert.match(text, /^# Best kettles under \$60!\n\n_Researched by Argus on .* with Claude Sonnet 5\.5\._\n\n> compare kettles\n\nBody \[1\]\./);
  assert.doesNotMatch(text, /Ignored heading/);
  assert.ok(insideDir(dir, a.path));
  assert.ok(!insideDir(dir, path.join(dir, "..", "evil.md")));
  assert.ok(!insideDir(dir, path.join(dir, "run.bat")));
  assert.deepEqual(listReports(dir, "kettles").length, 2);
  assert.deepEqual(listReports(dir, "monitors"), []);
  const card = reportCard(a, dir) as CardVisual;
  assert.match(card.links![0]!.url, /^jarvis-report:/);
  assert.equal(decodeURIComponent(card.links![0]!.url.slice("jarvis-report:".length)), a.path);
  assert.equal(slug("Ünïcode & spaces"), "unicode-spaces");
});

test("researchDir: the setting when it's an absolute local path, else Documents\\Argus\\Research (OneDrive when Documents lives there)", () => {
  const s = defaultSettings();
  // This PC's real Documents: a PC that had Documents\Jarvis before the rename keeps using it.
  assert.match(researchDir(s), /Documents[\\/](Argus|Jarvis)[\\/]Research$/);
  assert.equal(researchDir({ ...s, research: { dir: "C:\\Reports" } }), "C:\\Reports");
  assert.match(researchDir({ ...s, research: { dir: "\\\\server\\share" } }), /(Argus|Jarvis)[\\/]Research$/, "no network folders");
  // Documents where Windows really keeps it (User Shell Folders), e.g. moved into OneDrive.
  const docs = path.join("C:\\Users\\someone", "OneDrive", "Documents");
  assert.equal(defaultResearchDir(docs), path.join(docs, "Argus", "Research"));
  setKnownFolders({ documents: docs });
  try {
    assert.equal(researchDir(s), path.join(docs, "Argus", "Research"));
  } finally {
    setKnownFolders(null);
  }
});

test("save_report and open_report tools", async () => {
  const dir = tmp();
  const s = { ...defaultSettings(), research: { dir } };
  const opened: string[] = [];
  const [save, open] = researchTools({ settings: () => s, open: async (f) => void opened.push(f) });
  const r = (await save!.run({ title: "Kettles", markdown: COMPARE }, {} as never)) as { text: string; visual: TableVisual };
  assert.match(r.text, /Saved as .*Kettles|kettles\.md/);
  assert.equal(r.visual.kind, "table", "a comparison shows its table");
  await assert.rejects(save!.run({ title: "x", markdown: "short" }, {} as never), /too short/);
  await open!.run({}, { signal: new AbortController().signal } as never);
  assert.equal(opened.length, 1);
  assert.ok(opened[0]!.endsWith("kettles.md"));
  await assert.rejects(open!.run({ name: "monitors" }, { signal: new AbortController().signal } as never), /No report/);
});

test("an errand in compare mode: its own prompt and limits, a table and a saved report in its chat", async () => {
  const db = new Db(":memory:");
  const posts: { title: string; text: string; calls?: ToolCallView[] }[] = [];
  const saved: string[] = [];
  let prompt = "";
  const brain = async (): Promise<ErrandBrain> => ({
    label: "Claude Sonnet 5.5",
    run: async (r: ErrandRun) => {
      prompt = r.prompt;
      return COMPARE;
    },
  });
  const svc = new ErrandService({
    db,
    log: createLogger("t"),
    zone: () => "America/New_York",
    brain,
    tool: async () => ({ ok: true, text: "" }),
    post: (title, text, calls) => (posts.push({ title, text, calls }), "c1"),
    notify: () => {},
    emit: () => {},
    saveReport: (o) => {
      saved.push(o.title);
      return { path: "C:\\Reports\\2026-11-22 kettle-comparison.md", visual: { kind: "card", title: "Research report" } };
    },
    compareTable: (md, title) => compareTable(md, title),
  });
  const tool = errandTool(svc, { zone: () => "America/New_York", brain });
  const out = (await tool.run({ task: "compare kettles under $60", format: "compare" }, {} as never)) as { text: string };
  assert.match(out.text, /comparison table/);
  for (let i = 0; i < 50 && !posts.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(prompt.startsWith(COMPARE_PROMPT.slice(0, 60)));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0]!.calls!.map((c) => [c.name, c.visual!.kind]), [["show_table", "table"], ["show_card", "card"]]);
  assert.match(posts[0]!.text, /Saved as C:\\Reports/);
  assert.deepEqual(saved, ["Kettle comparison"]);
  // Existing databases get the new column; a plain errand is still a summary.
  assert.notEqual(REPORT_PROMPT, COMPARE_PROMPT);
  svc.dispose();
  db.close();
});
