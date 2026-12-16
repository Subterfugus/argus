/**
 * Text from pictures and scanned PDFs with Windows' own text recognition (Windows.Media.Ocr, offline, in the
 * languages the user has installed). It runs in its own Windows PowerShell 5.1 worker (WinRT types load there;
 * PowerShell 7 can't), at below-normal priority, one file at a time, so it never holds up the shared worker the
 * desktop tools use. PDFs: Windows.Data.Pdf renders each page (the first 10, ~200 dpi) to a bitmap for the OCR.
 *
 * Opening a file reads it, so callers must never hand this a OneDrive online-only file (knownfolders.isOnlineOnly).
 */
import { PsWorker } from "../util/psworker.ts";
import { psq } from "../util/proc.ts";
import { errMsg } from "../util/misc.ts";

/** One file → its text ("" when there is none). PDFs come back with "[Page N]" markers, like extract.ts. */
export type OcrRunner = (file: string, opts?: { signal?: AbortSignal }) => Promise<string>;

export interface OcrEngine {
  /** Whether OCR works here (Windows with an OCR language installed). Checked once, then cached. */
  available(): Promise<boolean>;
  read: OcrRunner;
}

/** Image types the OCR reads (Windows' BitmapDecoder handles all of them without extra codecs). */
export const OCR_IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".gif"]);
export const OCR_MAX_PAGES = 10;

const PRELUDE = String.raw`
try { [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal' } catch { }
Add-Type -AssemblyName System.Runtime.WindowsRuntime
if (-not $global:__ocrG) {
  $__m = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
  $global:__ocrG = ($__m | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation${"`"}1' })[0]
  $global:__ocrA = ($__m | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
}
function Wait-Task($k) { try { $done = $k.Wait(45000) } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; throw $e.Message }; if (-not $done) { throw 'OCR step timed out' } }
function Await($op, [Type]$t) { $k = $global:__ocrG.MakeGenericMethod($t).Invoke($null, @($op)); Wait-Task $k; $k.Result }
function AwaitA($op) { Wait-Task ($global:__ocrA.Invoke($null, @($op))) }
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
`;

const READ = String.raw`
if (-not $engine) { throw 'No OCR language is installed in Windows' }
$maxDim = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
function Read-Stream($stream) {
  $dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $w = $dec.PixelWidth; $h = $dec.PixelHeight
  $tf = New-Object Windows.Graphics.Imaging.BitmapTransform
  $big = [Math]::Max($w, $h)
  if ($big -gt $maxDim) { $s = $maxDim / $big; $tf.ScaledWidth = [uint32][Math]::Floor($w * $s); $tf.ScaledHeight = [uint32][Math]::Floor($h * $s) }
  $bmp = Await ($dec.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied, $tf, [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation, [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
  try { $r = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult]) } finally { $bmp.Dispose() }
  ($r.Lines | ForEach-Object { $_.Text }) -join "${"`"}n"
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($__path)) ([Windows.Storage.StorageFile])
$out = New-Object System.Text.StringBuilder
if ($__path -match '\.pdf$') {
  $doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
  $n = [Math]::Min([int]$doc.PageCount, $__pages)
  for ($i = 0; $i -lt $n; $i++) {
    $page = $doc.GetPage([uint32]$i)
    $opt = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $opt.DestinationWidth = [uint32][Math]::Max(200, [Math]::Floor([Math]::Min([double]$maxDim, $page.Size.Width * 200 / 96.0)))
    $ms = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    try { AwaitA ($page.RenderToStreamAsync($ms, $opt)); $t = Read-Stream $ms } finally { $ms.Dispose(); $page.Dispose() }
    [void]$out.Append("[Page $($i + 1)]${"`"}n$t${"`"}n${"`"}n")
  }
} else {
  $st = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try { [void]$out.Append((Read-Stream $st)) } finally { $st.Dispose() }
}
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($out.ToString()))
`;

/** Windows' OCR, or null off Windows. One worker per engine, started on first use, gone after a minute idle. */
export function windowsOcr(opts: { maxPages?: number } = {}): OcrEngine | null {
  if (process.platform !== "win32") return null;
  const worker = new PsWorker({ idleMs: 60_000 });
  const maxPages = opts.maxPages ?? OCR_MAX_PAGES;
  let ok: Promise<boolean> | null = null;
  let checkedAt = 0;
  return {
    available() {
      // A failed check (a slow first start) is tried again after an hour; a missing language stays missing.
      if (ok && Date.now() - checkedAt < 3600_000) return ok;
      checkedAt = Date.now();
      ok = worker
        .run(PRELUDE + "if ($engine) { 'yes' } else { 'no' }", { timeoutMs: 30_000 })
        .then((s) => {
          if (s.trim() === "no") checkedAt = Infinity;
          return s.trim() === "yes";
        })
        .catch(() => false);
      return ok;
    },
    async read(file, o = {}) {
      const pdf = /\.pdf$/i.test(file);
      const script = `${PRELUDE}$__path = ${psq(file)}\n$__pages = ${maxPages}\n${READ}`;
      try {
        const b64 = await worker.run(script, { timeoutMs: pdf ? 20_000 + 8_000 * maxPages : 30_000, signal: o.signal });
        return Buffer.from(b64.trim(), "base64").toString("utf8").replace(/\r\n/g, "\n").trim();
      } catch (e) {
        throw new Error(`OCR failed: ${errMsg(e).replace(/\s+/g, " ").slice(0, 160)}`);
      }
    },
  };
}

/** True when extracted PDF text is too thin to be the real thing (a scan with a stray header line, or nothing). */
export function looksScanned(text: string, pages: number): boolean {
  const body = text.replace(/\[Page \d+\]/g, "").replace(/\s+/g, "");
  return body.length < Math.max(1, Math.min(pages, OCR_MAX_PAGES)) * 20;
}
