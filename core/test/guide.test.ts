/**
 * The guide (docs/guide) against the app it describes. These are the checks that keep it from drifting: every link in
 * it lands somewhere, every Settings page and setting it names exists in the desktop's Settings, and "What's new" has
 * an entry for the version in package.json. A renamed setting or a removed page fails here until the guide says the
 * new thing.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { guideTool, loadGuide, parseChapter, searchGuide, sectionsOf } from "../src/guide.ts";
import type { ToolContext } from "../src/tools/types.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const guideDir = path.join(root, "docs", "guide");
const settingsDir = path.join(root, "desktop", "src", "dashboard", "settings");
const g = loadGuide(guideDir);

/** "Reminders that call you" → "reminders-that-call-you" (desktop/src/lib/guide.ts `slug`). */
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

// The desktop's Settings, read as text (catalog.ts imports icons, so it isn't imported here).
const catalog = fs.readFileSync(path.join(settingsDir, "catalog.ts"), "utf8");
const sections = new Map<string, string>();
for (const m of catalog.matchAll(/\{ id: "([a-z]+)", label: "([^"]+)", group:/g)) sections.set(m[1]!, m[2]!);
const rows = new Map<string, Set<string>>();
for (const m of catalog.matchAll(/\{ section: "([a-z]+)", label: "([^"]+)"/g)) (rows.get(m[1]!) ?? rows.set(m[1]!, new Set()).get(m[1]!)!).add(m[2]!);
/** Every piece of text the Settings pages can show: string literals and the words between tags. */
const shown = new Set<string>();
for (const f of fs.readdirSync(settingsDir).filter((x) => /\.tsx?$/.test(x))) {
  const src = fs.readFileSync(path.join(settingsDir, f), "utf8");
  for (const m of src.matchAll(/"([^"\n]{3,80})"|>\s*([^<>{}\n]{3,80}?)\s*</g)) shown.add((m[1] ?? m[2])!.trim());
}

const links = (md: string) => [...md.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)].map((m) => ({ text: m[1]!, url: m[2]! }));

describe("the guide's chapters", () => {
  it("load, each with a title, a group and a summary, under ids of their own", () => {
    assert.ok(g.chapters.length >= 20, `only ${g.chapters.length} chapters`);
    const files = fs.readdirSync(guideDir).filter((f) => f.endsWith(".md"));
    assert.equal(g.chapters.length, files.length, "a chapter file has no header (title and group)");
    assert.equal(new Set(g.chapters.map((c) => c.id)).size, g.chapters.length);
    for (const c of g.chapters) {
      assert.ok(c.summary.length > 10, `${c.id}: no summary`);
      assert.ok(c.markdown.length > 300, `${c.id}: nearly empty`);
    }
    assert.equal(g.chapters[0]!.id, "welcome");
    assert.match(g.rev, /^[0-9a-f]{16}$/);
  });

  it("keep a group's chapters together, so the list reads as groups", () => {
    const seen: string[] = [];
    for (const c of g.chapters) if (seen[seen.length - 1] !== c.group) seen.push(c.group);
    assert.equal(new Set(seen).size, seen.length, `a group appears twice: ${seen.join(", ")}`);
  });

  it("use only what both apps can show: no tables, pictures or HTML, headings from ## down", () => {
    for (const c of g.chapters) {
      assert.doesNotMatch(c.markdown, /^\|.*\|$/m, `${c.id}: a table`);
      assert.doesNotMatch(c.markdown, /!\[/, `${c.id}: a picture`);
      assert.doesNotMatch(c.markdown, /<\/?[a-z][^>]*>/i, `${c.id}: HTML`);
      assert.doesNotMatch(c.markdown, /^# /m, `${c.id}: a # heading (the title is the header's)`);
    }
  });
});

describe("the guide's links", () => {
  it("to another chapter all land on a chapter, and on a heading in it when one is named", () => {
    for (const c of g.chapters)
      for (const l of links(c.markdown).filter((x) => x.url.startsWith("guide:"))) {
        const [id, heading] = l.url.slice(6).split("#");
        const to = g.chapters.find((x) => x.id === id);
        assert.ok(to, `${c.id}: [${l.text}](${l.url}) names no chapter`);
        if (heading) {
          const have = [...to.markdown.matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => slug(m[1]!));
          assert.ok(have.includes(slug(decodeURIComponent(heading))), `${c.id}: ${l.url} names no heading in "${to.title}"`);
        }
      }
  });

  it("to Settings name a page that exists, by its name, and a setting the search knows", () => {
    assert.ok(sections.size >= 15 && rows.size >= 10, "couldn't read the settings catalog");
    for (const c of g.chapters)
      for (const l of links(c.markdown).filter((x) => x.url.startsWith("settings:"))) {
        const [section, setting] = l.url.slice(9).split("/");
        const label = sections.get(section!);
        assert.ok(label, `${c.id}: ${l.url} names no Settings page`);
        assert.equal(l.text, `Settings → ${label}`, `${c.id}: the link to ${l.url} should read "Settings → ${label}"`);
        if (setting) assert.ok(rows.get(section!)?.has(decodeURIComponent(setting)), `${c.id}: ${l.url}: no setting "${decodeURIComponent(setting)}" in catalog.ts`);
      }
  });

  it("are only to chapters, Settings and the web", () => {
    for (const c of g.chapters) for (const l of links(c.markdown)) assert.match(l.url, /^(guide:|settings:|https:\/\/)/, `${c.id}: ${l.url}`);
  });
});

describe("the places the guide names in Settings", () => {
  // "Settings → Voice → Sounds": the page must exist, and the words after it must be on some Settings page.
  // The phone app's own Settings are written "the phone's Settings → …" and aren't checked here.
  const paths: { chapter: string; rest: string }[] = [];
  for (const c of g.chapters)
    for (const m of c.markdown.replace(/\]\(settings:[^)]*\)/g, "]").matchAll(/(?<!phone's )(?<!phone’s )Settings → ([^\n]+)/g)) paths.push({ chapter: c.id, rest: m[1]! });

  it("are pages that exist", () => {
    assert.ok(paths.length > 30);
    for (const p of paths) assert.ok([...sections.values()].some((label) => p.rest.startsWith(label)), `${p.chapter}: "Settings → ${p.rest.slice(0, 40)}" isn't a Settings page`);
  });

  it("and, one level down, are words that page shows", () => {
    let checked = 0;
    for (const p of paths) {
      const label = [...sections.values()].filter((l) => p.rest.startsWith(l)).sort((a, b) => b.length - a.length)[0]!;
      const below = /^ → (.+)/.exec(p.rest.slice(label.length))?.[1];
      if (!below) continue;
      checked++;
      assert.ok([...shown].some((s) => s.length >= 4 && below.startsWith(s)), `${p.chapter}: "Settings → ${label} → ${below.slice(0, 40)}": nothing in Settings reads like that`);
    }
    assert.ok(checked >= 8);
  });
});

describe("What's new", () => {
  it("has an entry for the version being built", () => {
    const version = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
    const c = g.chapters.find((x) => x.id === "whats-new");
    assert.ok(c, "no whats-new chapter");
    assert.ok(new RegExp(`^## ${version.replace(/\./g, "\\.")}$`, "m").test(c.markdown), `docs/guide: What's new has no "## ${version}" entry`);
    assert.equal(g.chapters[g.chapters.length - 1]!.id, "whats-new", "What's new is the last chapter");
  });
});

describe("finding an answer in the guide", () => {
  const ctx = { signal: new AbortController().signal } as unknown as ToolContext;
  const top = (q: string) => searchGuide(g, q)[0];

  it("splits chapters into sections under their headings", () => {
    const s = sectionsOf(g);
    assert.ok(s.length > 100);
    assert.ok(s.some((x) => x.chapter.id === "calls" && x.heading === "Texting Argus"));
  });

  it("finds the section a question is about", () => {
    assert.ok(searchGuide(g, "how do I get you to call me when I don't answer a reminder").some((h) => h.chapter.id === "reminders" && h.heading === "Having Argus phone you"));
    assert.equal(top("text jarvis's number")?.chapter.id, "calls");
    assert.equal(top("never open list for research")?.chapter.id, "research");
    assert.equal(top("always listening hold the sphere")?.chapter.id, "talking");
    assert.equal(top("restore a backup")?.chapter.id, "backups");
    assert.deepEqual(searchGuide(g, "zzqx"), []);
  });

  it("the app_guide tool answers from it, with links as plain words", async () => {
    const tool = guideTool(() => g);
    assert.equal(tool.name, "app_guide");
    const said = async (question: string) => {
      const r = await tool.run({ question }, ctx);
      return typeof r === "string" ? r : r.text;
    };
    const answer = await said("how do I stop argus using my screen");
    assert.match(answer, /Ctrl\+Alt\+End/);
    assert.doesNotMatch(answer, /\]\((guide|settings):/);
    assert.match(await said("zzqx"), /Nothing in the guide/);
  });

  it("a chapter file without its header isn't a chapter", () => {
    assert.equal(parseChapter("03-x.md", "no header\n"), null);
    assert.equal(parseChapter("03-my-id.md", "---\ntitle: T\ngroup: G\n---\nBody")?.id, "my-id");
  });
});
