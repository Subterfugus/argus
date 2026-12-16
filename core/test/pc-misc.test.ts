import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildSearchSql, decodeText, likePattern, resolveUserPath, walkFind } from "../src/tools/pc/files.ts";
import { classifyTarget, matchWindows, type WindowInfo } from "../src/tools/pc/desktop.ts";
import { parseNvidiaSmi } from "../src/tools/pc/system.ts";
import { parseGpuLine, parseTypeperfRow, typeperfColumns } from "../src/stats.ts";
import { ToolError } from "../src/tools/types.ts";
import { tempDir } from "./tmp-dirs.ts";

test("resolveUserPath expands ~, env vars and relative paths", () => {
  assert.equal(resolveUserPath("~/x.txt"), path.join(os.homedir(), "x.txt"));
  assert.equal(resolveUserPath("%USERPROFILE%\\a"), path.join(process.env.USERPROFILE!, "a"));
  assert.equal(resolveUserPath("notes\\a.txt"), path.join(os.homedir(), "notes", "a.txt"));
  assert.ok(resolveUserPath("Downloads\\f.zip").toLowerCase().endsWith(path.join("downloads", "f.zip").toLowerCase()));
  assert.throws(() => resolveUserPath("  "), ToolError);
});

test("likePattern escapes SQL and maps wildcards", () => {
  assert.equal(likePattern("o'brien"), "o''brien");
  assert.equal(likePattern("100%_[x]"), "100[%][_][[]x]");
  assert.equal(likePattern("*.pdf"), "%.pdf");
  assert.equal(likePattern("a?c"), "a_c");
});

test("buildSearchSql", () => {
  const sql = buildSearchSql({ query: "tax return", folder: "C:\\Users\\me\\Documents", kind: "document", extension: "pdf", top: 20 });
  assert.match(sql, /^SELECT TOP 20 /);
  assert.match(sql, /System\.FileName LIKE '%tax%' AND System\.FileName LIKE '%return%'/);
  assert.match(sql, /SCOPE='file:C:\\Users\\me\\Documents'/);
  assert.match(sql, /System\.FileExtension = '\.pdf'/);
  assert.match(sql, /System\.Kind = 'document'/);
  assert.match(buildSearchSql({ query: "*.mp3", top: 5 }), /System\.FileName LIKE '%\.mp3'/);
});

test("decodeText handles BOMs, UTF-16 and binary", () => {
  assert.equal(decodeText(Buffer.from("héllo", "utf8")), "héllo");
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("x")])), "x");
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi there", "utf16le")])), "hi there");
  assert.equal(decodeText(Buffer.from("plain ascii text in utf16 without bom", "utf16le")), "plain ascii text in utf16 without bom");
  assert.equal(decodeText(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d, 1, 2, 3, 0, 5])), null);
});

test("walkFind finds files in a temp tree within budget", async () => {
  const root = tempDir("jv-walk-");
  try {
    fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "a", "b", "Tax Return 2024.pdf"), "x");
    fs.writeFileSync(path.join(root, "a", "tax notes.txt"), "x");
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "tax return.pdf"), "x");
    const r = await walkFind({ query: "tax return", roots: [root], limit: 10 });
    assert.equal(r.complete, true);
    assert.deepEqual(r.files.map((f) => path.basename(f.path)), ["Tax Return 2024.pdf"]);
    const pdfs = await walkFind({ query: "*.pdf", roots: [root], limit: 10 });
    assert.equal(pdfs.files.length, 1);
    const docs = await walkFind({ query: "tax", roots: [root], kind: "document", limit: 10 });
    assert.equal(docs.files.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("classifyTarget allows urls/ms-settings/mailto/existing paths, blocks programs and other schemes", () => {
  assert.deepEqual(classifyTarget("https://example.com/a?b=1"), { kind: "url", value: "https://example.com/a?b=1" });
  assert.equal(classifyTarget("ms-settings:display").kind, "url");
  assert.equal(classifyTarget("mailto:a@b.com?subject=Hi&body=x").kind, "url");
  assert.deepEqual(classifyTarget("www.bbc.co.uk"), { kind: "url", value: "https://www.bbc.co.uk/" });
  assert.deepEqual(classifyTarget("github.com/foo"), { kind: "url", value: "https://github.com/foo" });
  assert.throws(() => classifyTarget("javascript:alert(1)"), ToolError);
  assert.throws(() => classifyTarget("file:///C:/Windows/notepad.exe"), ToolError);
  assert.throws(() => classifyTarget("C:\\definitely\\missing\\file.txt"), /Not found/);
  const t = classifyTarget(os.tmpdir());
  assert.equal(t.kind, "path");
  assert.ok(t.kind === "path" && t.folder);
  const exe = path.join(os.tmpdir(), `jv-test-${process.pid}.exe`);
  fs.writeFileSync(exe, "x");
  try {
    assert.throws(() => classifyTarget(exe), /program or script/);
  } finally {
    fs.rmSync(exe, { force: true });
  }
});

test("matchWindows prefers process name, then title segments", () => {
  const w = (Process: string, Title: string, i: number): WindowInfo => ({ Hwnd: i, Pid: i, Process, Title, Minimized: false, Foreground: false });
  const wins = [
    w("Code", "stats.ts - jarvis - Visual Studio Code", 1),
    w("chrome", "Inbox (3) - Gmail - Google Chrome", 2),
    w("Discord", "#general | Friends - Discord", 3),
    w("EXCEL", "budget.xlsx - Excel", 4),
  ];
  assert.equal(matchWindows("chrome", wins)[0].win.Hwnd, 2);
  assert.equal(matchWindows("gmail", wins)[0].win.Hwnd, 2);
  assert.equal(matchWindows("discord", wins)[0].win.Hwnd, 3);
  assert.equal(matchWindows("vs code", wins)[0].win.Hwnd, 1);
  assert.equal(matchWindows("budget", wins)[0].win.Hwnd, 4);
  assert.equal(matchWindows("spotify", wins).length, 0);
});

test("nvidia-smi and stats parsers", () => {
  assert.deepEqual(parseNvidiaSmi("NVIDIA GeForce RTX 4070 Ti SUPER, 35, 5120, 16376, 52\n"), [
    { name: "NVIDIA GeForce RTX 4070 Ti SUPER", util: 35, memUsedMb: 5120, memTotalMb: 16376, tempC: 52 },
  ]);
  assert.deepEqual(parseNvidiaSmi("NVIDIA-SMI has failed"), []);
  assert.deepEqual(parseGpuLine("35, 4096, 16384"), { gpu: 35, vram: 25, usedMiB: 4096, totalMiB: 16384 });
  assert.deepEqual(parseGpuLine("12, 2048, 8192, 54, NVIDIA GeForce RTX 4070"), { gpu: 12, vram: 25, usedMiB: 2048, totalMiB: 8192, tempC: 54, name: "NVIDIA GeForce RTX 4070" });
  assert.deepEqual(parseGpuLine("12, 2048, 8192, [N/A], [N/A]"), { gpu: 12, vram: 25, usedMiB: 2048, totalMiB: 8192 });
  assert.equal(parseGpuLine("[N/A], 1, 2"), null);
  const cols = typeperfColumns(
    '"(PDH-CSV 4.0)","\\\\PC\\Network Interface(Eth)\\Bytes Received/sec","\\\\PC\\Network Interface(WiFi)\\Bytes Received/sec","\\\\PC\\Network Interface(Eth)\\Bytes Sent/sec","\\\\PC\\Network Interface(WiFi)\\Bytes Sent/sec"',
  );
  assert.deepEqual(cols, [null, "rx", "rx", "tx", "tx"]);
  assert.deepEqual(parseTypeperfRow(cols, '"11/18/2026 01:10:44.691","36103374.4","10.0","680934.29","5.0"'), { down: 36103374, up: 680934 });
  assert.equal(parseTypeperfRow(cols, '"x"," "'), null);
});
