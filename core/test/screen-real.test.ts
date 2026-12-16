/**
 * The screen layer on the real Windows screen.
 *
 * Always (Windows only): monitors, screenshots of each monitor at the model's size (and their latency), windows,
 * the cursor, the input clock. Read-only; nothing is saved.
 *
 * With JARVIS_REAL_COMPUTER=1 only (it shows windows and moves the real mouse briefly, so run it once, while nobody
 * is using the PC):
 *  - a small red test window with WDA_EXCLUDEFROMCAPTURE (what the desktop's banner uses) doesn't appear in a
 *    capture, while the same window without it does;
 *  - a click, typing and keys into a text box in a window this test opens itself (not Notepad: Windows 11's
 *    Notepad restores the user's own session of tabs and keeps the test's in it). The cursor is put back.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WindowsScreen } from "../src/screen/screen.ts";
import { frameFor, toPhysical } from "../src/screen/geometry.ts";
import { parseCombo } from "../src/screen/keys.ts";
import { powershell } from "../src/util/proc.ts";
import { tempDir } from "./tmp-dirs.ts";

const win = process.platform === "win32";
const real = win && process.env.JARVIS_REAL_COMPUTER === "1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("screen layer on this PC (read-only)", { skip: !win && "Windows only" }, () => {
  it("lists monitors, captures each at the model's size quickly, lists windows", async () => {
    const s = new WindowsScreen();
    try {
      const ms = await s.monitors();
      assert.ok(ms.length >= 1);
      assert.ok(ms.some((m) => m.primary));
      for (const m of ms) {
        const f = frameFor(m, "monitor", m.index);
        await s.capture(m, f.imageWidth, f.imageHeight);
        const times: number[] = [];
        let b64 = "";
        for (let i = 0; i < 3; i++) {
          const t = performance.now();
          b64 = await s.capture(m, f.imageWidth, f.imageHeight);
          times.push(performance.now() - t);
        }
        assert.ok(b64.startsWith("/9j/"), "a JPEG");
        const buf = Buffer.from(b64, "base64");
        // JPEG SOF0 holds the picture's size: it must be exactly the frame's.
        const sof = buf.indexOf(Buffer.from([0xff, 0xc0]));
        assert.ok(sof > 0);
        assert.equal(buf.readUInt16BE(sof + 5), f.imageHeight);
        assert.equal(buf.readUInt16BE(sof + 7), f.imageWidth);
        const best = Math.min(...times);
        console.log(`monitor ${m.index} ${m.width}×${m.height} @${m.dpi}dpi → ${f.imageWidth}×${f.imageHeight}: ${times.map((x) => Math.round(x)).join(", ")} ms, ${Math.round(buf.length / 1024)} KB`);
        assert.ok(best < 1000, `screenshot took ${Math.round(best)} ms`);
      }
      const wins = await s.windows();
      assert.ok(Array.isArray(wins));
      for (const w of wins) assert.ok(w.hwnd > 0 && typeof w.process === "string");
      const c = await s.cursor();
      const idle = await s.idle();
      assert.equal(typeof c.x, "number");
      assert.ok(idle.last > 0 && idle.now > 0);
    } finally {
      s.dispose();
    }
  });
});

describe("screen layer on this PC (shows windows, moves the mouse)", { skip: !real && "set JARVIS_REAL_COMPUTER=1 to run" }, () => {
  it("a window excluded from capture isn't in a screenshot", async () => {
    // Two red squares at the top left of the main monitor: one excluded (WDA_EXCLUDEFROMCAPTURE = 0x11), one not.
    const r = await powershell(
      `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint a); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][W.U]::SetProcessDPIAware()
function Make($x) { $f = New-Object Windows.Forms.Form; $f.FormBorderStyle = 'None'; $f.TopMost = $true; $f.ShowInTaskbar = $false; $f.StartPosition = 'Manual'; $f.BackColor = [Drawing.Color]::FromArgb(255, 0, 0); $f.Bounds = New-Object Drawing.Rectangle($x, 40, 120, 120); $f }
$a = Make 40; $b = Make 200
$a.Show(); $b.Show()
$ok = [W.U]::SetWindowDisplayAffinity($a.Handle, 0x11)
[Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 400; [Windows.Forms.Application]::DoEvents()
$bmp = New-Object Drawing.Bitmap 400, 200
$g = [Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen(0, 0, 0, 0, $bmp.Size); $g.Dispose()
$pa = $bmp.GetPixel(100, 100); $pb = $bmp.GetPixel(260, 100)
$a.Close(); $b.Close()
ConvertTo-Json -Compress -InputObject @{ ok = $ok; a = @($pa.R, $pa.G, $pa.B); b = @($pb.R, $pb.G, $pb.B) }`,
      { timeoutMs: 30_000 },
    );
    assert.equal(r.code, 0, r.stderr);
    const o = JSON.parse(r.stdout.trim()) as { ok: boolean; a: number[]; b: number[] };
    const red = (p: number[]) => p[0]! > 240 && p[1]! < 15 && p[2]! < 15;
    console.log("excluded window pixel", o.a, "normal window pixel", o.b, "affinity set:", o.ok);
    assert.equal(o.ok, true, "SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) works here");
    assert.equal(red(o.b), true, "the normal window shows in the capture");
    assert.equal(red(o.a), false, "the excluded window doesn't");
  });

  it("clicks, types and presses keys in a window the test opened itself", async () => {
    // A plain text box in its own PowerShell window (not Notepad: Windows 11's Notepad restores the user's own
    // session of tabs and keeps ours in it). Ctrl+S writes the box to a temp file and closes the window.
    const dir = tempDir("jarvis-screen-");
    const out = path.join(dir, "typed.txt");
    const title = `Argus screen test ${Date.now()}`;
    const script = `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$f = New-Object Windows.Forms.Form; $f.Text = '${title}'; $f.StartPosition = 'CenterScreen'; $f.Size = New-Object Drawing.Size(700, 420); $f.TopMost = $true; $f.KeyPreview = $true
$t = New-Object Windows.Forms.TextBox; $t.Multiline = $true; $t.Dock = 'Fill'; $t.Font = New-Object Drawing.Font('Segoe UI', 14); $f.Controls.Add($t)
$f.Add_KeyDown({ param($s, $e) if ($e.Control -and $e.KeyCode -eq 'S') { [IO.File]::WriteAllText('${out.replace(/'/g, "''")}', $t.Text); $f.Close() } })
$f.Add_Shown({ $f.Activate() })
# Started hidden (no console): the first ShowWindow takes the hidden start state, so show it twice.
$f.Show(); $f.Hide(); $f.Show(); $f.Activate()
[Windows.Forms.Application]::Run($f)`;
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true });
    const s = new WindowsScreen();
    const home = await s.cursor();
    try {
      let w = null;
      for (let i = 0; i < 60 && !w; i++) {
        await sleep(250);
        w = (await s.windows()).find((x) => x.title === title) ?? null;
      }
      assert.ok(w, "the test window appeared");
      await s.focus(w.hwnd);
      await sleep(250);
      assert.equal((await s.foreground())?.hwnd, w.hwnd, "the test window is in front");
      // A click in the middle of its text box, through the same mapping the model's coordinates use.
      const ms = await s.monitors();
      const mid = { x: w.x + w.width / 2, y: w.y + w.height / 2 };
      const m = ms.find((x) => mid.x >= x.x && mid.x < x.x + x.width && mid.y >= x.y && mid.y < x.y + x.height) ?? ms[0]!;
      const f = frameFor(m, "monitor", m.index);
      const p = toPhysical(f, Math.round(((mid.x - m.x) * f.imageWidth) / m.width), Math.round(((mid.y - m.y) * f.imageHeight) / m.height));
      // (Just shown, Windows may still be fading it in: wait until it's what's under the point.)
      let under = await s.windowAt(p.x, p.y);
      for (let i = 0; i < 20 && under?.hwnd !== w.hwnd; i++) {
        await sleep(150);
        under = await s.windowAt(p.x, p.y);
      }
      assert.equal(under?.hwnd, w.hwnd, `under the pointer: ${JSON.stringify(under)}; the test window: ${JSON.stringify(w)}`);
      assert.ok((await s.click(p.x, p.y, "left", 1, [])) > 0);
      assert.deepEqual(await s.cursor(), p, "the pointer is exactly where the model's coordinate maps");
      await sleep(250);
      const el = await s.element(null);
      console.log("focused element:", el?.type, "password:", el?.password);
      console.log("element under the click:", (await s.element(p))?.type);
      assert.equal(el?.password, false);
      assert.ok((await s.type("Hello from Argus ✓\nsecond line")) > 0);
      assert.ok((await s.keys(parseCombo("ctrl+home").vks, 0, 1)) > 0);
      assert.ok((await s.type("Top: ")) > 0);
      const mark = await s.idle();
      assert.ok((await s.keys(parseCombo("ctrl+s").vks, 0, 1)) > 0);
      let text = "";
      for (let i = 0; i < 20 && !text; i++) {
        await sleep(200);
        if (fs.existsSync(out)) text = fs.readFileSync(out, "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");
      }
      assert.equal(text, "Top: Hello from Argus ✓\nsecond line");
      // Injected input moves Windows' last-input clock (what "the user took over" compares against).
      assert.ok((await s.idle()).last !== mark.last);
    } finally {
      if (child.exitCode === null) child.kill();
      await s.move(home.x, home.y).catch(() => 0);
      s.dispose();
    }
  });
});
