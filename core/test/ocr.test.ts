/**
 * Windows' OCR (src/docs/ocr.ts): when a PDF counts as a scan, receipts read by OCR in the money ledger (a stand-in
 * engine), and, with JARVIS_REAL_OCR=1 on Windows, the real Windows.Media.Ocr on a picture and a "scanned" PDF made
 * here in a temp folder.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { looksScanned, windowsOcr, type OcrEngine } from "../src/docs/ocr.ts";
import { Db } from "../src/db.ts";
import { createLogger } from "../src/util/log.ts";
import { MoneyService } from "../src/money/service.ts";
import { moneyTools } from "../src/money/tools.ts";
import { powershell } from "../src/util/proc.ts";
import type { ToolContext, ToolResult } from "../src/tools/types.ts";

test("a PDF counts as scanned when its text layer is empty or a stray line per page", () => {
  assert.equal(looksScanned("", 3), true);
  assert.equal(looksScanned("[Page 1]\n\n\n[Page 2]\n", 2), true);
  assert.equal(looksScanned("[Page 1]\nScanned by Office Lens\n\n[Page 2]\n\n[Page 3]\n", 3), true);
  assert.equal(looksScanned("[Page 1]\nThe lease runs from March to February and the rent is due on the first.", 1), false);
});

test("a receipt picture saved by the money ledger is read by OCR when the model gave no merchant or total", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-ocr-money-"));
  const seen: string[] = [];
  const ocr: OcrEngine = {
    available: async () => true,
    async read(file) {
      seen.push(file);
      assert.ok(fs.existsSync(file), "OCR gets a real file");
      return "EXAMPLE HARDWARE\nNov 18, 2026\nHammer 12.00\nTOTAL $23.40";
    },
  };
  const db = new Db(":memory:");
  const svc = new MoneyService({ db, log: createLogger("t"), now: () => new Date(2026, 10, 22, 10).getTime(), documentsDir: dir, ocr });
  const tool = moneyTools(svc, db).find((t) => t.name === "money_receipt")!;
  const ctx = { conversationId: "c1", callId: "x", signal: new AbortController().signal, log: createLogger("t"), dataDir: dir, settings: () => ({}) as never, services: null } as unknown as ToolContext;
  try {
    const pic = path.join(dir, "IMG_0001.jpg");
    fs.writeFileSync(pic, Buffer.alloc(2000, 7));
    const r = (await tool.run({ path: pic }, ctx)) as ToolResult & { text: string };
    assert.equal(seen.length, 1);
    assert.ok(!fs.existsSync(seen[0]), "the temporary copy is removed");
    assert.match(r.text, /2026-11-18 Example Hardware 23\.40\.jpg/);
    assert.match(r.text, /Added it to the ledger/);
    // The model read it itself: no OCR.
    await tool.run({ path: pic, merchant: "Example Cafe", total: 4.5, date: "2026-11-19" }, ctx);
    assert.equal(seen.length, 1);
    // No OCR available: saved as before, without a total.
    const plain = new MoneyService({ db: new Db(":memory:"), log: createLogger("t"), documentsDir: dir });
    const r2 = (await moneyTools(plain, db).find((t) => t.name === "money_receipt")!.run({ path: pic }, ctx)) as ToolResult & { text: string };
    assert.match(r2.text, /No total/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const REAL = process.platform === "win32" && process.env.JARVIS_REAL_OCR === "1";

test("the real Windows OCR reads a picture and a scanned PDF (JARVIS_REAL_OCR=1)", { skip: !REAL && "set JARVIS_REAL_OCR=1 on Windows" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-ocr-real-"));
  const png = path.join(dir, "receipt.png");
  const pdf = path.join(dir, "scan.pdf");
  try {
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const made = await powershell(
      `Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 900, 300
$g = [System.Drawing.Graphics]::FromImage($bmp); $g.Clear([System.Drawing.Color]::White)
$f = New-Object System.Drawing.Font 'Arial', 28
$g.DrawString("ACME HARDWARE${"`"}nReceipt 2026-11-20${"`"}nTOTAL 42.17", $f, [System.Drawing.Brushes]::Black, 20, 20)
$bmp.Save(${q(png)}, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()
try {
  $img = [System.Drawing.Image]::FromFile(${q(png)})
  $pd = New-Object System.Drawing.Printing.PrintDocument
  $pd.PrinterSettings.PrinterName = 'Microsoft Print to PDF'
  if ($pd.PrinterSettings.IsValid) {
    $pd.PrinterSettings.PrintToFile = $true; $pd.PrinterSettings.PrintFileName = ${q(pdf)}
    $pd.PrintController = New-Object System.Drawing.Printing.StandardPrintController
    $pd.add_PrintPage({ param($s, $e) $e.Graphics.DrawImage($img, 50, 50, 600, 200); $e.HasMorePages = $false })
    $pd.Print()
  }
  $img.Dispose()
} catch { }`,
      { timeoutMs: 60_000 },
    );
    assert.equal(made.code, 0, made.stderr);
    const ocr = windowsOcr()!;
    assert.equal(await ocr.available(), true, "an OCR language is installed");
    const text = await ocr.read(png);
    assert.match(text, /ACME HARDWARE/);
    assert.match(text, /42\.17/);
    for (let i = 0; i < 50 && !fs.existsSync(pdf); i++) await new Promise((r) => setTimeout(r, 100));
    if (fs.existsSync(pdf)) {
      const t2 = await ocr.read(pdf);
      assert.match(t2, /^\[Page 1\]\n[\s\S]*ACME HARDWARE/);
    }
    await assert.rejects(ocr.read(path.join(dir, "missing.png")), /OCR failed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
