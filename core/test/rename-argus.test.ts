/**
 * The rename from Jarvis to Argus (1.20): a PC that had Jarvis keeps its folders and data, a new PC gets Argus,
 * the stored assistant name "Jarvis" becomes "Argus" once, and "Jarvis" said out of habit still works.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { dataDirDefault, documentsAppDir, localAppData, namedDir, roamingAppData } from "../src/util/appdirs.ts";
import { gvProfileDir } from "../src/calls/gvweb/browser.ts";
import { phoneProfileDir } from "../src/calls/gvweb/home.ts";
import { llmDir } from "../src/providers/llamaserver.ts";
import { defaultResearchDir } from "../src/research.ts";
import { assertNotSensitive } from "../src/tools/pc/files.ts";
import { WindowsWakeTimers } from "../src/calls/waketimer.ts";
import type { Settings } from "@jarvis/protocol";
import { SettingsStore, defaultSettings, DEFAULT_VAULT } from "../src/settings.ts";
import type { Db } from "../src/db.ts";
import { quickCommand, type QuickEnv } from "../src/quick.ts";
import { alwaysOnCommand, alwaysOnVerdict } from "../src/voice/alwayson.ts";
import { isClosingWord, isRepeatRequest } from "../src/voice/text.ts";
import { tempDir } from "./tmp-dirs.ts";

const L = "C:\\Users\\Me\\AppData\\Local";
const R = "C:\\Users\\Me\\AppData\\Roaming";
const env = { LOCALAPPDATA: L, APPDATA: R } as NodeJS.ProcessEnv;
const have = (...ps: string[]) => {
  const set = new Set(ps.map((p) => p.toLowerCase()));
  return (p: string) => set.has(p.toLowerCase());
};

test("namedDir: the old Jarvis folder wins whenever it exists; a new PC gets Argus", () => {
  assert.equal(namedDir(R, "", have()), `${R}\\Argus`);
  assert.equal(namedDir(R, "", have(`${R}\\Jarvis`)), `${R}\\Jarvis`);
  // Both there (a stray new folder): still the old one, so it can never hide the real data.
  assert.equal(namedDir(R, "", have(`${R}\\Jarvis`, `${R}\\Argus`)), `${R}\\Jarvis`);
  assert.equal(namedDir(R, "", have(`${R}\\Argus`)), `${R}\\Argus`);
  assert.equal(namedDir(L, " Chrome", have(`${L}\\Jarvis Chrome`)), `${L}\\Jarvis Chrome`);
  assert.equal(namedDir(L, " Browser", have(`${L}\\Jarvis Chrome`)), `${L}\\Argus Browser`, "each folder is judged on its own");
});

test("app data, Documents, Google Voice, the phone line, the local model: old folders stay in use", () => {
  assert.equal(roamingAppData(env), R);
  assert.equal(localAppData(env), L);
  assert.equal(dataDirDefault(env, have()), `${R}\\Argus`);
  assert.equal(dataDirDefault(env, have(`${R}\\Jarvis`)), `${R}\\Jarvis`);
  assert.equal(dataDirDefault(env, have(`${R}\\Jarvis`, `${R}\\Argus`)), `${R}\\Jarvis`);

  const docs = "C:\\Users\\Me\\Documents";
  assert.equal(documentsAppDir(docs, have()), `${docs}\\Argus`);
  assert.equal(documentsAppDir(docs, have(`${docs}\\Jarvis`)), `${docs}\\Jarvis`);

  assert.equal(gvProfileDir(env, have()), `${L}\\Argus\\voice-browser`);
  assert.equal(gvProfileDir(env, have(`${L}\\Jarvis\\voice-browser`)), `${L}\\Jarvis\\voice-browser`);
  // The install folder alone (no sign-in made in it yet) doesn't pin the old name.
  assert.equal(gvProfileDir(env, have(`${L}\\Jarvis`)), `${L}\\Argus\\voice-browser`);

  assert.equal(phoneProfileDir(env, have()), `${L}\\Argus Phone\\EBWebView`);
  assert.equal(phoneProfileDir(env, have(`${L}\\Jarvis Phone`)), `${L}\\Jarvis Phone\\EBWebView`);

  const home = "C:\\Users\\Me";
  assert.equal(llmDir(home, have()), `${home}\\.argus-llm`);
  assert.equal(llmDir(home, have(`${home}\\.jarvis-llm`)), `${home}\\.jarvis-llm`);
});

test("research reports: Documents\\Jarvis\\Research on a PC that has it, else Documents\\Argus\\Research", () => {
  const docs = tempDir("argus-docs-");
  assert.equal(defaultResearchDir(docs), path.join(docs, "Argus", "Research"));
  fs.mkdirSync(path.join(docs, "Jarvis"));
  assert.equal(defaultResearchDir(docs), path.join(docs, "Jarvis", "Research"), "old report links keep working");
});

test("the file tools refuse Argus's own data under either name", () => {
  const was = process.env.APPDATA;
  process.env.APPDATA = R;
  try {
    for (const p of [`${R}\\Jarvis\\jarvis.db`, `${R}\\Argus\\jarvis.db`, `${R}\\Argus\\voice\\google-tts.key`, `${R}\\Jarvis`])
      assert.throws(() => assertNotSensitive(p), /credentials|keys/, p);
    assert.doesNotThrow(() => assertNotSensitive(`${R}\\Argusish\\notes.txt`));
  } finally {
    if (was === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = was;
  }
});

test("wake timers: a wake-up call set before the rename (\\Jarvis\\) is still listed and removed", async () => {
  const scripts: string[] = [];
  const w = new WindowsWakeTimers(async (s) => {
    scripts.push(s);
    return { code: 0, stdout: s.includes("Get-ScheduledTask") ? "Wake for call tmr_old\nWake for call tmr_new\nWake for call tmr_old\n" : "", stderr: "", timedOut: false };
  });
  assert.deepEqual(await w.list(), ["tmr_old", "tmr_new"]);
  assert.match(scripts[0]!, /-TaskPath '\\Argus\\'/);
  assert.match(scripts[0]!, /-TaskPath '\\Jarvis\\'/);
  await w.clear("tmr_old");
  assert.match(scripts[1]!, /-TaskName 'Wake for call tmr_old' -TaskPath '\\Argus\\'/);
  assert.match(scripts[1]!, /-TaskName 'Wake for call tmr_old' -TaskPath '\\Jarvis\\'/);
  await w.set("tmr_old", 1_800_000_000_000);
  assert.match(scripts[2]!, /Unregister-ScheduledTask -TaskName 'Wake for call tmr_old' -TaskPath '\\Jarvis\\'/, "a moved call leaves no old task behind");
  assert.match(scripts[2]!, /Register-ScheduledTask -TaskName 'Wake for call tmr_old' -TaskPath '\\Argus\\'/);
});

/** Just the two meta rows SettingsStore reads and writes. */
function fakeDb(meta: Record<string, string>): Db & { meta: Record<string, string> } {
  return { meta, getMeta: (k: string) => meta[k], setMeta: (k: string, v: string) => void (meta[k] = v) } as unknown as Db & { meta: Record<string, string> };
}
const stored = (patch: (s: Settings) => void, rev?: number) => {
  const s = defaultSettings();
  patch(s);
  return fakeDb({ settings: JSON.stringify(s), ...(rev === undefined ? {} : { settingsRev: String(rev) }) });
};

test("settings: a stored assistant name of Jarvis becomes Argus once; a chosen name, a later Jarvis and the vault stay", () => {
  assert.equal(defaultSettings().persona.name, "Argus");
  assert.equal(DEFAULT_VAULT, "Argus");

  // Before the rename (rev 2): the old default follows the app's new name, the vault keeps its real name.
  const db = stored((s) => {
    s.persona.name = "Jarvis";
    s.vault = { ...s.vault!, vaultName: "Jarvis" };
  }, 2);
  const st = new SettingsStore(db);
  assert.equal(st.get().persona.name, "Argus");
  assert.equal(st.get().vault?.vaultName, "Jarvis", "the Proton Pass vault the owner made is really called Jarvis");
  assert.equal(db.meta.settingsRev, "3");
  assert.equal((JSON.parse(db.meta.settings!) as Settings).persona.name, "Argus", "saved, so it happens once");

  // Picked Jarvis again after the rename: kept.
  st.patch({ persona: { name: "Jarvis" } });
  assert.equal(new SettingsStore(db).get().persona.name, "Jarvis");

  // A name the user chose is never touched.
  assert.equal(new SettingsStore(stored((s) => void (s.persona.name = "Friday"), 2)).get().persona.name, "Friday");
  // A database with no rev at all (the oldest installs) is migrated too.
  assert.equal(new SettingsStore(stored((s) => void (s.persona.name = "Jarvis"))).get().persona.name, "Argus");
  // A new PC: nothing stored, the default.
  assert.equal(new SettingsStore(fakeDb({})).get().persona.name, "Argus");
});

test("settings: the old local-model move still applies only below rev 2", () => {
  const local = (s: Settings) => {
    s.provider = "local";
    s.model = "jarvis";
  };
  const d = defaultSettings();
  const old = new SettingsStore(stored(local, 1)).get();
  assert.equal(old.provider, d.provider);
  const rev2 = new SettingsStore(stored(local, 2)).get();
  assert.equal(rev2.provider, "local", "picked local after rev 2: kept");
  assert.equal(rev2.model, "jarvis");
});

const quickEnv = (name: string): QuickEnv => ({ name, rooms: ["Bedroom"], presets: [], usable: () => true });

test("quick commands: the persona's name, Argus and Jarvis are all taken as filler", () => {
  for (const name of ["Argus", "Jarvis", "Friday"]) {
    for (const said of ["Argus, lights off", "Jarvis lights off", "hey argus turn the lights off", "lights off, jarvis", `${name}, lights off please`]) {
      const p = quickCommand(said, quickEnv(name));
      assert.equal(p?.tool, "lights_set", `${name}: ${said}`);
    }
  }
});

test("always-on and spoken patterns: both names", () => {
  for (const name of ["Argus", "Friday"]) {
    assert.equal(alwaysOnCommand("Argus, keep listening", name), "on");
    assert.equal(alwaysOnCommand("jarvis stop listening", name), "off");
  }
  const ctx = { named: false, allowLone: false, recent: false, topic: [] };
  for (const t of ["Pardon, Jarvis?", "so pardon jarvis", "Argus, say that again", "pardon argus"]) {
    assert.ok(isRepeatRequest(t), t);
    assert.equal(alwaysOnVerdict(t, ctx).why, "repeat", t);
  }
  assert.ok(isRepeatRequest("Friday, say that again", "Friday"));
  for (const t of ["thanks Argus", "thank you jarvis", "okay thanks argus"]) assert.ok(isClosingWord(t), t);
});
