import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanQuery, matchApps, mergeIndex, resolveApp, scoreName, type AppEntry } from "../src/tools/pc/apps.ts";

const app = (name: string, kind: AppEntry["kind"] = "lnk"): AppEntry => ({ name, kind, target: kind === "lnk" ? `C:\\x\\${name}.lnk` : `id!${name}` });

const APPS: AppEntry[] = [
  "Google Chrome",
  "Chrome Remote Desktop",
  "Visual Studio Code",
  "Visual Studio 2022",
  "Visual Studio Installer",
  "Spotify",
  "Steam",
  "SteelSeries GG",
  "Notepad",
  "Notepad++",
  "Microsoft Edge",
  "Word",
  "Excel",
  "Adobe Photoshop 2025",
  "File Explorer",
  "Discord",
  "OBS Studio",
  "Calculator",
  "Terminal",
  "Windows PowerShell",
  "Task Scheduler",
].map((n) => app(n));

test("cleanQuery strips filler", () => {
  assert.equal(cleanQuery("Open the Spotify app"), "spotify");
  assert.equal(cleanQuery("launch my calculator"), "calculator");
  assert.equal(cleanQuery("  Notepad++ "), "notepadpp");
});

test("scoreName ordering: exact > prefix > word-prefix > initials > substring > subsequence", () => {
  const exact = scoreName("spotify", "Spotify");
  const prefix = scoreName("spot", "Spotify");
  const wordPrefix = scoreName("photoshop", "Adobe Photoshop 2025");
  const initials = scoreName("vsc", "Visual Studio Code");
  const substring = scoreName("tify", "Spotify");
  const subseq = scoreName("sptfy", "Spotify");
  assert.ok(exact > prefix, "exact > prefix");
  assert.ok(prefix > wordPrefix, "prefix > word-prefix");
  assert.ok(wordPrefix > initials, "word-prefix > initials");
  assert.ok(initials > substring, "initials > substring");
  assert.ok(substring > subseq, "substring > subsequence");
  assert.ok(subseq > 0);
  assert.equal(scoreName("xyz", "Spotify"), 0);
});

test("aliases map common names", () => {
  assert.equal(matchApps("chrome", APPS)[0].app.name, "Google Chrome");
  assert.equal(matchApps("vscode", APPS)[0].app.name, "Visual Studio Code");
  assert.equal(matchApps("code", APPS)[0].app.name, "Visual Studio Code");
  assert.equal(matchApps("VS Code", APPS)[0].app.name, "Visual Studio Code");
  assert.equal(matchApps("edge", APPS)[0].app.name, "Microsoft Edge");
  assert.equal(matchApps("explorer", APPS)[0].app.name, "File Explorer");
});

test("resolveApp launches confident matches", () => {
  const r = (q: string) => resolveApp(q, APPS);
  for (const [q, want] of [
    ["spotify", "Spotify"],
    ["Spotify", "Spotify"],
    ["notepad", "Notepad"],
    ["notepad++", "Notepad++"],
    ["photoshop", "Adobe Photoshop 2025"],
    ["discord", "Discord"],
    ["obs", "OBS Studio"],
    ["chrome", "Google Chrome"],
    ["calc", "Calculator"],
    ["powershell", "Windows PowerShell"],
    ["open the steam app", "Steam"],
  ] as const) {
    const res = r(q);
    assert.equal(res.kind, "launch", `${q} → ${JSON.stringify(res)}`);
    if (res.kind === "launch") assert.equal(res.app.name, want, q);
  }
});

test("settings is a builtin ms-settings: target", () => {
  const res = resolveApp("settings", []);
  assert.equal(res.kind, "launch");
  if (res.kind === "launch") assert.equal(res.app.target, "ms-settings:");
});

test("ambiguous queries return top 3 suggestions", () => {
  const res = resolveApp("visual studio", APPS);
  assert.equal(res.kind, "ambiguous");
  if (res.kind === "ambiguous") {
    assert.equal(res.options.length, 3);
    assert.ok(res.options.every((o) => o.name.startsWith("Visual Studio")));
  }
});

test("no match", () => {
  const res = resolveApp("blender", APPS);
  assert.equal(res.kind, "none");
});

test("mergeIndex dedupes, prefers .lnk and drops junk", () => {
  const merged = mergeIndex(
    [
      { n: "Spotify", p: "C:\\a\\Spotify.lnk", t: "C:\\Spotify.exe" },
      { n: "Spotify", p: "C:\\b\\Spotify.lnk", t: "C:\\Spotify.exe" },
      { n: "Uninstall Foo", p: "C:\\a\\Uninstall Foo.lnk", t: "C:\\foo\\unins000.exe" },
      { n: "Foo Help", p: "C:\\a\\Foo Help.lnk", t: "C:\\foo\\help.chm" },
      { n: "Foo Website", p: "C:\\a\\Foo Website.lnk", t: "https://foo.example" },
    ],
    [
      { n: "Spotify", id: "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify" },
      { n: "Calculator", id: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" },
      { n: "Docs", id: "https://docs.example" },
    ],
  );
  assert.deepEqual(
    merged.map((m) => [m.name, m.kind]),
    [
      ["Calculator", "app"],
      ["Spotify", "lnk"],
    ],
  );
});
