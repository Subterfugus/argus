/**
 * Projects in memory (src/memory/projects.ts): grouped by name, latest status, the people involved, and recall
 * of everything about a project named in a question. Fictional people and projects only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryItem } from "@jarvis/protocol";
import { projectName, projectRecall, projectsOf, projectStatus } from "../src/memory/projects.ts";

let t = Date.UTC(2026, 10, 1);
const mem = (text: string, kind: MemoryItem["kind"] = "project"): MemoryItem => ({ id: `m${(t += 1000)}`, text, kind, createdAt: t, source: "explicit" });

test("project names and status words", () => {
  assert.equal(projectName("Sam is building the Atlas app with Priya."), "Atlas");
  assert.equal(projectName('Sam is writing a book called "Night Trains".'), "Night Trains");
  assert.equal(projectName("Project Harbor is on hold until spring."), "Harbor");
  assert.equal(projectName("Sam is working on Kitchen Remodel with Jordan."), "Kitchen Remodel");
  assert.equal(projectName("The garden project is going well."), "garden");
  assert.equal(projectName("Sam likes tea."), null);
  assert.equal(projectStatus("Project Harbor is on hold until spring."), "paused");
  assert.equal(projectStatus("The Atlas app shipped last week."), "done");
  assert.equal(projectStatus("Night Trains is stuck waiting for the editor."), "blocked");
  assert.equal(projectStatus("Sam likes tea."), null);
});

test("projects: grouped, newest status wins, people involved are the ones Argus knows", () => {
  const all = [
    mem("Priya is Sam's colleague at work.", "person"),
    mem("Jordan is Sam's brother-in-law.", "person"),
    mem("Sam is building the Atlas app with Priya."),
    mem("Project Harbor is on hold until spring."),
    mem("The Atlas app is blocked waiting for the API keys."),
    mem("Sam is working on Kitchen Remodel with Jordan."),
    mem("Priya reviews the Atlas designs on Fridays.", "fact"),
  ];
  const ps = projectsOf(all, "Sam");
  const atlas = ps.find((p) => p.name === "Atlas")!;
  assert.equal(atlas.status, "blocked", "the newest status");
  assert.deepEqual(atlas.people, ["Priya"]);
  assert.equal(atlas.memoryIds.length, 3, "a fact naming the project joins it");
  assert.equal(atlas.notes[0], "Priya reviews the Atlas designs on Fridays.");
  assert.equal(ps.find((p) => p.name === "Harbor")!.status, "paused");
  assert.deepEqual(ps.find((p) => p.name === "Kitchen Remodel")!.people, ["Jordan"]);
  assert.ok(!ps.some((p) => p.people.includes("Sam")), "the user isn't one of the people involved");
});

test("recall: a project named in the question brings all its memories; 'what am I working on' lists active ones", () => {
  const all = [
    mem("Sam is building the Atlas app with Priya."),
    mem("The Atlas app is in beta."),
    mem("Project Harbor shipped in October."),
    mem("Sam is working on Kitchen Remodel with Jordan."),
    mem("Sam likes tea.", "preference"),
  ];
  assert.deepEqual(projectRecall("how's the atlas app going?", all).map((m) => m.text), ["Sam is building the Atlas app with Priya.", "The Atlas app is in beta."]);
  const working = projectRecall("what am I working on?", all).map((m) => m.text);
  assert.ok(working.some((x) => x.includes("Atlas")) && working.some((x) => x.includes("Kitchen")));
  assert.ok(!working.some((x) => x.includes("Harbor")), "done projects are left out");
  assert.deepEqual(projectRecall("what's the weather", all), []);
});
