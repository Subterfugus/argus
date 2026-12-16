/**
 * Answers from the user's own files (src/knowledge): chunking with page/section, what gets indexed, the
 * incremental index end to end on a temp folder (never the user's real Documents), hybrid search and the tool's
 * cited output.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chunkText, CHUNK_CHARS } from "../src/knowledge/chunk.ts";
import { cleanFolder, isExcludedPath, sanitizeConfig, suggestedFolders } from "../src/knowledge/rules.ts";
import { FileIndex, type Embedder, type FileIndexDeps } from "../src/knowledge/index.ts";
import { fallbackKnownFolder, isOnlineOnly, knownFolderPath, oneDriveRoots, parseShellFolders, setKnownFolders } from "../src/util/knownfolders.ts";
import type { OcrEngine } from "../src/docs/ocr.ts";
import { ftsQuery, quantize } from "../src/knowledge/store.ts";
import { fileLink, fileSearchTool, formatHits, snippet } from "../src/knowledge/tool.ts";
import { createLogger } from "../src/util/log.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");

test("chunks keep where they are: PDF pages, PowerPoint slides, Excel sheets, Markdown sections, else lines", () => {
  const pdf = chunkText("[Page 1]\nIntro text\n\n[Page 2]\nThe rent is due on the 1st.", ".pdf");
  assert.deepEqual(pdf.map((c) => c.loc), ["page 1", "page 2"]);
  assert.equal(pdf[1].text, "The rent is due on the 1st.");
  assert.deepEqual(chunkText("Slide 1:\nHello\n\nSlide 2:\nAgenda", ".pptx").map((c) => c.loc), ["slide 1", "slide 2"]);
  assert.deepEqual(chunkText("Sheet: Budget\na,b\n1,2", ".xlsx").map((c) => c.loc), ["sheet Budget"]);
  const md = chunkText("# Setup\nintro\n## Windows\nrun the installer\n## Mac\ndrag to Applications\n# FAQ\nnone", ".md");
  assert.deepEqual(md.map((c) => c.loc), ["section Setup", "section Setup › Windows", "section Setup › Mac", "section FAQ"]);
  assert.match(md[1].text, /^## Windows\nrun the installer/, "the heading stays in its section's text");
  const plain = chunkText("one\ntwo\nthree", ".txt");
  assert.deepEqual(plain.map((c) => c.loc), ["lines 1–3"]);
  // Long text: overlapping windows near the chunk size, never mid-word at the start.
  const long = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} talks about something.`).join(" ");
  const parts = chunkText(long, ".txt");
  assert.ok(parts.length >= 4);
  assert.ok(parts.every((p) => p.text.length <= CHUNK_CHARS + 5));
  assert.ok(parts.slice(1).every((p) => /^[A-Za-z0-9]/.test(p.text)));
});

test("what's indexed: picked folders minus tooling folders, lock files, other types and the user's excludes", () => {
  const root = path.join(os.tmpdir(), "docs-root");
  const ex = (rel: string, exclude: string[] = []) => isExcludedPath(path.join(root, rel), root, exclude);
  assert.equal(ex("notes/todo.md"), false);
  assert.equal(ex("Report.PDF"), false);
  assert.equal(ex("app/node_modules/pkg/README.md"), true);
  assert.equal(ex("repo/.git/description.txt"), true);
  assert.equal(ex("~$Report.docx"), true, "Office lock file");
  assert.equal(ex("setup.exe"), true);
  assert.equal(ex("photo.jpg"), true);
  assert.equal(ex("code/main.ts"), true, "code isn't a document");
  assert.equal(ex("Archive/old.md", ["archive"]), true);
  assert.equal(ex("Work/Archive2/old.md", ["archive"]), false);
  assert.equal(ex("data/big.csv", ["*.csv"]), true);
  assert.equal(ex("Projects/old/plan.md", ["projects\\old"]), true);
  assert.equal(ex("Projects/new/plan.md", ["projects\\old"]), false);
  assert.equal(ex("private/diary.md", [path.join(root, "private")]), true);
  assert.equal(ex("../outside.md"), true);

  assert.equal(cleanFolder("relative\\path"), null);
  assert.equal(cleanFolder("C:\\"), null, "a whole drive is too much");
  assert.equal(cleanFolder("\\\\server\\share\\docs"), null, "no network shares");
  assert.equal(cleanFolder(`"${root}\\"`), root);
  const c = sanitizeConfig({ folders: [root, path.join(root, "sub"), root.toUpperCase(), 5, "x"], exclude: ["Archive", "archive", " ", "*.csv"] });
  assert.deepEqual(c.folders, [root], "duplicates and folders inside another are dropped");
  assert.deepEqual(c.exclude, ["Archive", "*.csv"]);
});

test("search helpers: FTS query from plain words, int8 vectors keep cosine, snippets centre on the query", () => {
  assert.equal(ftsQuery("When is the rent due?"), '"rent" OR "due"');
  assert.equal(ftsQuery("  "), "");
  assert.equal(ftsQuery('drop "table"; --'), '"drop" OR "table"');
  const a = [0.1, 0.5, -0.3, 0.8];
  const b = [0.2, 0.4, -0.1, 0.9];
  const qa = quantize(a);
  const qb = quantize(b);
  let dot = 0;
  for (let i = 0; i < 4; i++) dot += qa.q[i] * qb.q[i];
  const cos = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]) / (Math.hypot(...a) * Math.hypot(...b));
  assert.ok(Math.abs(dot * qa.scale * qb.scale - cos) < 0.01);
  const text = `${"filler words here. ".repeat(60)}The boiler service is booked for March. ${"more filler. ".repeat(60)}`;
  assert.match(snippet(text, "boiler service"), /^….*boiler service is booked.*…$/);
});

/** A tiny stand-in embedding model: words hashed into 64 buckets, so similar wording gives similar vectors. */
const fakeEmbed: Embedder = async (texts) =>
  texts.map((t) => {
    const v = new Array(64).fill(0);
    for (const w of t.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
      let h = 0;
      for (const ch of w.slice(0, 5)) h = (h * 31 + ch.charCodeAt(0)) % 64;
      v[h] += 1;
    }
    return v;
  });

async function settle(idx: FileIndex, ms = 8000): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    await idx.rescan();
    await new Promise((r) => setTimeout(r, 30));
    const s = idx.status();
    if (s.queued === 0 && s.state === "idle" && s.embedded === s.chunks) return;
    if (Date.now() > until) throw new Error(`index didn't settle: ${JSON.stringify(s)}`);
  }
}

function makeIndex(dir: string, o: { embed?: Embedder | null; busy?: () => boolean } & Partial<Pick<FileIndexDeps, "ocr" | "stat" | "extract">> = {}) {
  let saved = "";
  const idx = new FileIndex({
    dataDir: dir,
    log,
    embed: o.embed === undefined ? fakeEmbed : o.embed,
    embedModel: () => "fake-embed",
    busy: o.busy ?? (() => false),
    load: () => saved || undefined,
    save: (j) => (saved = j),
    memory: true,
    watch: false,
    gapMs: 0,
    ...(o.ocr ? { ocr: o.ocr } : {}),
    ...(o.stat ? { stat: o.stat } : {}),
    ...(o.extract ? { extract: o.extract } : {}),
    oneDriveRoots: [],
  });
  return { idx, saved: () => saved };
}

test("the file index: picks up a temp folder, cites file and section, follows edits, deletes and excludes", async () => {
  const dir = tempDir("jarvis-files-");
  const docs = path.join(dir, "Docs");
  fs.mkdirSync(path.join(docs, "node_modules", "x"), { recursive: true });
  fs.mkdirSync(path.join(docs, "Archive"));
  fs.writeFileSync(path.join(docs, "Lease notes.md"), "# Rent\nThe rent is 900 a month, due on the first.\n# Deposit\nThe deposit is two months' rent, returned within 30 days.");
  fs.writeFileSync(path.join(docs, "boiler.txt"), "Boiler service booked with an engineer for 14 March.");
  fs.writeFileSync(path.join(docs, "node_modules", "x", "README.md"), "rent rent rent");
  fs.writeFileSync(path.join(docs, "Archive", "old lease.md"), "Old rent was 700.");
  fs.writeFileSync(path.join(docs, "empty.txt"), "");
  const { idx, saved } = makeIndex(dir);
  try {
    assert.equal(idx.status().state, "off");
    idx.setConfig({ folders: [docs] });
    assert.match(saved(), /Docs/);
    await settle(idx);
    let st = idx.status();
    assert.equal(st.files, 3, "md + txt + archive; node_modules and the empty file are skipped");
    assert.equal(st.folders[0].files, 3);
    assert.equal(st.embedded, st.chunks);
    assert.equal(st.keywordOnly, false);

    const hits = await idx.search("when is the rent due", 3);
    assert.equal(path.basename(hits[0].path), "Lease notes.md");
    assert.equal(hits[0].loc, "section Rent");
    assert.ok(hits[0].via.includes("keyword") && hits[0].via.includes("meaning"));
    // By meaning alone (no shared keyword with "engineer appointment" except via the fake vector's buckets) and by file name.
    assert.equal(path.basename((await idx.search("boiler", 1))[0].path), "boiler.txt");
    assert.ok((await idx.search("lease notes", 5)).some((h) => h.via.includes("name")));

    // The tool: cited, with an open link, marked as outside text.
    const tool = fileSearchTool(() => idx);
    assert.equal(tool.untrusted, "your own files");
    assert.equal(tool.risk, "safe");
    const ctx = { voice: false, conversationId: "c", callId: "x", signal: new AbortController().signal, log, dataDir: dir, settings: () => ({}) as never, services: null } as ToolContext;
    const out = await tool.run({ query: "rent due" }, ctx);
    const text = typeof out === "string" ? out : out.text;
    assert.match(text, /\[1\] Lease notes\.md \(section Rent\)/);
    assert.ok(text.includes(`Open: [Lease notes.md](${fileLink(path.join(docs, "Lease notes.md"))})`));
    assert.match(text, /cite each fact with its file name and page\/section/);

    // An edit is re-read; a deleted file leaves; an exclude drops a folder.
    fs.writeFileSync(path.join(docs, "boiler.txt"), "Boiler service moved to 21 March, a longer note than before.");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(docs, "boiler.txt"), later, later);
    await settle(idx);
    assert.match((await idx.search("boiler service", 1))[0].text, /21 March/);
    fs.rmSync(path.join(docs, "boiler.txt"));
    await settle(idx);
    assert.equal((await idx.search("boiler", 3)).filter((h) => h.path.endsWith("boiler.txt")).length, 0);
    idx.setConfig({ exclude: ["Archive"] });
    await settle(idx);
    assert.equal(idx.status().files, 1);
    // Only files inside the index may be opened from a result.
    assert.equal(idx.isIndexed(path.join(docs, "Lease notes.md")), true);
    assert.equal(idx.isIndexed(path.join(docs, "node_modules", "x", "README.md")), false);
    // Dropping the folder empties the index.
    st = idx.setConfig({ folders: [] });
    assert.equal(st.state, "off");
    assert.equal(st.files, 0);
    assert.throws(() => idx.setConfig({ folders: [path.join(dir, "nope")] }), /no folder/);
  } finally {
    idx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the file index waits while the user is busy, and works by keyword when the embedding model is off", async () => {
  const dir = tempDir("jarvis-files-");
  fs.writeFileSync(path.join(dir, "plan.md"), "# Trip\nFlights to Lisbon on Friday.");
  let busy = true;
  const { idx } = makeIndex(dir, {
    embed: async () => {
      throw new Error("Ollama helpers are off");
    },
    busy: () => busy,
  });
  try {
    idx.setConfig({ folders: [dir] });
    await idx.rescan();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(idx.status().state, "waiting");
    assert.equal(idx.status().files, 0, "nothing read while busy");
    busy = false;
    const until = Date.now() + 8000;
    while (idx.status().files < 1 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 100));
    const st = idx.status();
    assert.equal(st.files, 1);
    assert.equal(st.embedded, 0);
    assert.equal(st.keywordOnly, true);
    const hits = await idx.search("Lisbon flights", 3);
    assert.equal(hits.length, 1);
    assert.deepEqual(hits[0].via.sort(), ["keyword"]);
    assert.match(formatHits("Lisbon flights", hits, { files: 1, keywordOnly: true, voice: true }), /keyword search only[\s\S]*Say which file it came from/);
  } finally {
    idx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that can't be read is recorded, not retried until it changes, and doesn't count as indexed", async () => {
  const dir = tempDir("jarvis-files-");
  fs.writeFileSync(path.join(dir, "broken.docx"), "not a zip");
  fs.writeFileSync(path.join(dir, "ok.txt"), "hello world");
  const { idx } = makeIndex(dir);
  try {
    idx.setConfig({ folders: [dir] });
    await settle(idx);
    const st = idx.status();
    assert.equal(st.failed, 1);
    assert.equal(st.files, 1);
    await idx.rescan();
    assert.equal(idx.status().queued, 0, "unchanged broken file isn't queued again");
  } finally {
    idx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────── real folder locations, online-only files, code projects, OCR ─────────────

test("known folders come from User Shell Folders (variables expanded), else home\\Name, else OneDrive\\Name", () => {
  const out = [
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
    "    AppData    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Roaming",
    "    Desktop    REG_EXPAND_SZ    %USERPROFILE%\\OneDrive\\Desktop",
    "    My Music    REG_EXPAND_SZ    %USERPROFILE%\\Music",
    "    My Pictures    REG_EXPAND_SZ    D:\\Photos\\",
    "    My Video    REG_EXPAND_SZ    %USERPROFILE%\\Videos",
    "    Personal    REG_EXPAND_SZ    C:\\Users\\sam\\Documents",
    "    {374DE290-123F-4565-9164-39C4925E467B}    REG_EXPAND_SZ    %userprofile%\\Downloads",
    "    Favorites    REG_SZ    %NOPE%\\Favorites",
  ].join("\r\n");
  const got = parseShellFolders(out, { USERPROFILE: "C:\\Users\\sam" });
  assert.deepEqual(got, {
    desktop: "C:\\Users\\sam\\OneDrive\\Desktop",
    music: "C:\\Users\\sam\\Music",
    pictures: "D:\\Photos",
    videos: "C:\\Users\\sam\\Videos",
    documents: "C:\\Users\\sam\\Documents",
    downloads: "C:\\Users\\sam\\Downloads",
  });
  const home = "C:\\Users\\sam";
  const od = "C:\\Users\\sam\\OneDrive";
  assert.equal(fallbackKnownFolder("documents", home, () => true, od), path.join(home, "Documents"));
  assert.equal(fallbackKnownFolder("documents", home, (p) => p.startsWith(od), od), path.join(od, "Documents"));
  assert.equal(fallbackKnownFolder("documents", home, () => false, od), path.join(home, "Documents"));
  // Suggestions are the real folders, not a OneDrive copy that happens to exist.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-known-"));
  try {
    fs.mkdirSync(path.join(dir, "Documents"));
    fs.mkdirSync(path.join(dir, "OneDrive", "Documents"), { recursive: true });
    assert.deepEqual(suggestedFolders((n) => path.join(dir, n === "documents" ? "Documents" : "Desktop")), [path.join(dir, "Documents")]);
    setKnownFolders({ documents: path.join(dir, "Documents") });
    assert.equal(knownFolderPath("documents"), path.join(dir, "Documents"));
  } finally {
    setKnownFolders(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("online-only: no blocks and over 1 KB anywhere, or no blocks inside a OneDrive folder; never without blocks info", () => {
  const roots = ["C:\\Users\\sam\\OneDrive"];
  assert.equal(isOnlineOnly({ size: 50_000, blocks: 0 }, "D:\\Docs\\a.pdf", roots), true);
  assert.equal(isOnlineOnly({ size: 50_000, blocks: 104 }, "D:\\Docs\\a.pdf", roots), false);
  assert.equal(isOnlineOnly({ size: 300, blocks: 0 }, "D:\\Docs\\tiny.txt", roots), false, "a tiny local file lives in the file table");
  assert.equal(isOnlineOnly({ size: 300, blocks: 0 }, "C:\\Users\\sam\\OneDrive\\Notes\\tiny.txt", roots), true);
  assert.equal(isOnlineOnly({ size: 50_000 }, "D:\\Docs\\a.pdf", roots), false);
  assert.deepEqual(oneDriveRoots({ OneDrive: "C:\\Users\\sam\\OneDrive", OneDriveConsumer: "C:\\Users\\sam\\OneDrive", OneDriveCommercial: "C:\\Users\\sam\\OneDrive - Work" }), [
    "C:\\Users\\sam\\OneDrive",
    "C:\\Users\\sam\\OneDrive - Work",
  ]);
});

/** fs.stat, but the named files look like OneDrive placeholders (full size, no blocks). */
const fakeOnline = (online: Set<string>) => async (p: string) => {
  const st = await fs.promises.stat(p);
  if (!online.has(path.resolve(p).toLowerCase())) return st;
  return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { blocks: 0, size: Math.max(st.size, 4096) }) as fs.Stats;
};

test("online-only files are never read; what was read before they went online-only stays searchable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-files-"));
  const a = path.join(dir, "local.md");
  const b = path.join(dir, "cloud.md");
  const c = path.join(dir, "later.md");
  fs.writeFileSync(a, "Local notes about the garden shed.");
  fs.writeFileSync(b, "Cloud notes about the passport renewal.");
  fs.writeFileSync(c, "Notes about the boiler, freed up later.");
  const online = new Set([b.toLowerCase()]);
  const read: string[] = [];
  const { idx } = makeIndex(dir, { stat: fakeOnline(online), extract: async (n, buf) => (read.push(n), { kind: "text", text: buf.toString("utf8") }) });
  try {
    idx.setConfig({ folders: [dir] });
    await settle(idx);
    assert.deepEqual(read.sort(), ["later.md", "local.md"], "the online-only file was never opened");
    assert.equal(idx.status().onlineOnly, 1);
    assert.equal(idx.status().files, 2);
    // "Free up space" on a file already read: it isn't read again, and its text stays.
    online.add(c.toLowerCase());
    await idx.recheck([c]);
    await settle(idx);
    assert.equal(idx.status().onlineOnly, 2);
    assert.equal(path.basename((await idx.search("boiler", 1))[0].path), "later.md");
    assert.equal(read.length, 2);
    await idx.indexFile(b, dir);
    assert.equal(read.length, 2, "indexFile refuses an online-only file too");
  } finally {
    idx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("code projects (a .git folder or file below a picked folder) are left out unless includeCode; the picked folder never is", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-files-"));
  const w = (rel: string, text = "Notes about the quarterly plan.") => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  w(".git/HEAD", "ref: refs/heads/main"); // the picked folder is itself a repo: still read
  w("plan.md");
  w("Work/report.md");
  w("Work/app/.git/HEAD", "ref: refs/heads/main");
  w("Work/app/README.md");
  w("Work/app/docs/guide.md");
  w("Work/app-wt/.git", "gitdir: ../app/.git/worktrees/x"); // a worktree: .git is a file
  w("Work/app-wt/CHANGELOG.md");
  const { idx, saved } = makeIndex(dir);
  try {
    idx.setConfig({ folders: [dir] });
    await settle(idx);
    assert.equal(idx.status().files, 2, "plan.md and Work/report.md only");
    assert.equal(idx.covered(path.join(dir, "Work", "app", "docs", "guide.md")), null, "the watcher agrees");
    assert.equal(idx.covered(path.join(dir, "Work", "app-wt", "new.md")), null);
    assert.equal(idx.covered(path.join(dir, "Work", "report.md")), dir);
    await idx.recheck([path.join(dir, "Work", "app", "README.md")]);
    assert.equal(idx.status().queued, 0);
    // A project made later (git init) drops out at the next scan.
    w("Work/new/.git/HEAD", "x");
    w("Work/new/notes.md");
    await settle(idx);
    assert.equal(idx.status().files, 2);
    let st = idx.setConfig({ includeCode: true });
    assert.equal(st.includeCode, true);
    assert.match(saved(), /"includeCode":true/);
    await settle(idx);
    assert.equal(idx.status().files, 6);
    st = idx.setConfig({ includeCode: false });
    assert.equal(st.includeCode, undefined);
    await settle(idx);
    assert.equal(idx.status().files, 2);
    assert.deepEqual(sanitizeConfig({ folders: [], exclude: [], includeCode: "yes" }), { folders: [], exclude: [] });
  } finally {
    idx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A stand-in OCR: text per file name and a log of what it read. */
function fakeOcr(texts: Record<string, string>, o: { available?: boolean } = {}) {
  const read: string[] = [];
  const engine: OcrEngine = {
    available: async () => o.available ?? true,
    async read(file) {
      read.push(path.basename(file));
      return texts[path.basename(file)] ?? "";
    },
  };
  return { engine, read };
}

test("OCR: pictures are read only when OCR is available, scans get their text, empty results aren't retried", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-files-"));
  fs.writeFileSync(path.join(dir, "whiteboard.png"), Buffer.alloc(3000, 1));
  fs.writeFileSync(path.join(dir, "cat.jpg"), Buffer.alloc(3000, 2));
  fs.writeFileSync(path.join(dir, "scan.pdf"), Buffer.alloc(3000, 3));
  fs.writeFileSync(path.join(dir, "typed.pdf"), Buffer.alloc(3000, 4));
  const extract = async (n: string) =>
    n === "scan.pdf"
      ? { kind: "document" as const, text: "", note: "PDF, 2 pages, no text layer (scanned?)" }
      : { kind: "document" as const, text: "[Page 1]\nThe typed contract renewal terms are on page one.", note: "PDF, 1 page" };
  // Without OCR: no pictures, and the scan is recorded as unreadable.
  const off = fakeOcr({}, { available: false });
  const a = makeIndex(dir, { ocr: off.engine, extract });
  try {
    a.idx.setConfig({ folders: [dir] });
    await settle(a.idx);
    const st = a.idx.status();
    assert.equal(st.ocr, undefined);
    assert.equal(st.files, 1, "typed.pdf only");
    assert.equal(st.failed, 1, "the scan");
    assert.deepEqual(off.read, []);
  } finally {
    a.idx.stop();
  }
  // With OCR.
  const on = fakeOcr({ "whiteboard.png": "Sprint goals\nShip the passport renewal form", "scan.pdf": "[Page 1]\nLease agreement for the flat\n\n[Page 2]\nSigned by both tenants" });
  const b = makeIndex(dir, { ocr: on.engine, extract });
  try {
    b.idx.setConfig({ folders: [dir] });
    await settle(b.idx);
    const st = b.idx.status();
    assert.equal(st.ocr, true);
    assert.equal(st.failed, 0);
    assert.equal(st.files, 4, "the cat photo is remembered as a picture without words");
    assert.deepEqual(on.read.sort(), ["cat.jpg", "scan.pdf", "whiteboard.png"], "a PDF with a text layer isn't OCR'd");
    const hit = (await b.idx.search("lease agreement", 1))[0];
    assert.equal(path.basename(hit.path), "scan.pdf");
    assert.equal(hit.loc, "page 1");
    assert.equal(b.idx.store.file_(path.join(dir, "scan.pdf"))?.note, "PDF, 2 pages, text read by OCR");
    assert.equal(b.idx.store.file_(path.join(dir, "cat.jpg"))?.note, "Picture, no text in it");
    assert.equal(path.basename((await b.idx.search("passport renewal", 1))[0].path), "whiteboard.png");
    assert.equal(b.idx.isIndexed(path.join(dir, "whiteboard.png")), true);
    await b.idx.rescan();
    assert.equal(b.idx.status().queued, 0, "nothing is OCR'd again until it changes");
    assert.equal(on.read.length, 3);
  } finally {
    b.idx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OCR: a scan read before OCR was there is read once it is; OCR stops when the user gets busy and resumes later", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-files-"));
  fs.writeFileSync(path.join(dir, "scan.pdf"), Buffer.alloc(3000, 3));
  fs.writeFileSync(path.join(dir, "note.png"), Buffer.alloc(3000, 1));
  const extract = async () => ({ kind: "document" as const, text: "", note: "PDF, 1 page, no text layer (scanned?)" });
  let available = false;
  let busy = false;
  let holding = true;
  const read: string[] = [];
  const engine: OcrEngine = {
    available: async () => available,
    async read(file, opts = {}) {
      const name = path.basename(file);
      read.push(name);
      if (holding && name === "note.png") {
        await new Promise<void>((_res, rej) => opts.signal?.addEventListener("abort", () => rej(new Error("Cancelled"))));
      }
      return name === "scan.pdf" ? "[Page 1]\nWater bill for October, 48.20" : "Remember to call the dentist";
    },
  };
  const { idx } = makeIndex(dir, { ocr: engine, extract, busy: () => busy });
  try {
    idx.setConfig({ folders: [dir] });
    await settle(idx);
    assert.equal(idx.status().failed, 1, "the scan, while there's no OCR");
    available = true;
    void idx.rescan();
    // The picture's OCR is under way; the user starts talking to Argus: it's stopped and queued again.
    const until = Date.now() + 5000;
    while (!read.includes("note.png") && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    assert.ok(read.includes("note.png"));
    busy = true;
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(idx.status().queued >= 1, "back in the queue");
    assert.equal(idx.status().state, "waiting");
    holding = false;
    busy = false;
    await settle(idx);
    const st = idx.status();
    assert.equal(st.failed, 0);
    assert.equal(st.files, 2);
    assert.equal(read.filter((n) => n === "note.png").length, 2, "read again after the interruption");
    assert.equal(path.basename((await idx.search("water bill", 1))[0].path), "scan.pdf");
    assert.equal(path.basename((await idx.search("dentist", 1))[0].path), "note.png");
  } finally {
    idx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
