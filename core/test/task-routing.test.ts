import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultTaskRouting, decideTask, matchTask, taskModelReady, usesTaskRule, type ProviderInfo, type TaskModel,
} from "@jarvis/protocol";
import { Db } from "../src/db.ts";
import { SettingsStore } from "../src/settings.ts";
import { browserTaskTool } from "../src/browser/tools.ts";
import type { ToolContext, ToolDef } from "../src/tools/types.ts";
import { accountEffort } from "../src/providers/claude.ts";

const terra: TaskModel = { provider: "codex", model: "gpt-6.1-terra" };
const astra: TaskModel = { provider: "codex", model: "gpt-6.3-astra" };
const haiku: TaskModel = { provider: "claude", model: "claude-haiku-5-5" };
const provider: ProviderInfo = { id: "codex", label: "Codex", available: true, models: [terra, astra].map(m => ({ id: m.model, label: m.model, tier: "frontier" })) };
const claude: ProviderInfo = { id: "claude", label: "Claude", available: true, models: [{ id: haiku.model, label: "Haiku", tier: "standard" }] };

test("routing matches the tester examples, restricted tasks, one-time choices, and new topics", () => {
  const rules = defaultTaskRouting().rules;
  for (const [text, kind] of [
    ["Summarize the article in my current browser tab.", "browse"],
    ["Compare fares on three airline sites and verify their baggage fees.", "complex"],
    ["Open Gmail in Chrome and compare the two hotel quotes in my inbox.", "mail"],
    ["Compare the sources in three browser tabs for my homework on Canvas.", "school"],
    ["Check my e-mail", "mail"], ["do my homerwork", "school"], ["Check math assignment", "school"],
    ["Explain these guitar tabs", "other"], ["Help me choose a gift", "other"],
  ]) assert.equal(matchTask(text).kind, kind, text);
  assert.equal(matchTask("What does this mean?", undefined, true).kind, "browse");
  assert.equal(matchTask("What does this mean?", undefined, true, "assignment.pdf").kind, "school");
  assert.equal(matchTask("Open the second one and check the dates", "mail").kind, "mail");
  assert.equal(matchTask("Now walk me through the second problem step by step.", "school").kind, "school");
  assert.equal(matchTask("Which of those options is the best value?", "complex").kind, "complex");
  assert.equal(matchTask("Compare flights on three websites", "mail").kind, "complex");
  assert.equal(matchTask("Now compare them across three sites", "browse").kind, "complex");
  assert.equal(matchTask("Now compare them across three sites", "mail").kind, "mail");
  assert.equal(matchTask("Open this page", "other").kind, "browse");
  assert.equal(usesTaskRule(matchTask("click Save in Excel"), "click Save in Excel"), false);
  const result = decideTask(matchTask("Use GPT-6.1 Terra to compare sites"), rules.complex, [provider]);
  assert.deepEqual(result, { choice: terra, effort: "high", backup: false });
  assert.equal("error" in decideTask(matchTask("Use Astra for my homework"), rules.school, [provider]), true);
});

test("signed-out, limited, restricted and missing models cannot run, and backup requires a rule", () => {
  const rule = defaultTaskRouting().rules.mail;
  const mail = matchTask("read Gmail");
  assert.equal("error" in decideTask(mail, rule, [{ ...provider, available: false }]), true);
  assert.equal("error" in decideTask(mail, rule, [{ ...provider, models: [] }]), true);
  rule.backup = astra;
  assert.equal("error" in decideTask(mail, rule, [provider], undefined, true), true);
  rule.backup = haiku;
  assert.deepEqual(decideTask(mail, rule, [provider, claude], undefined, true), { choice: haiku, effort: "low", backup: true });
  for (const account of [{ signedIn: false }, { signedIn: true, limitedUntil: Date.now() + 60_000 }, { signedIn: true, models: ["other"] }])
    assert.equal(taskModelReady(haiku, { ...claude, accounts: [{ id: "1", label: "A", ...account }] }), false);
  assert.equal(accountEffort({ voice: false, taskEffort: true, effort: "low" }, { effort: "high" }).effort, "low");
});

test("rules persist, clear backups and defend against a bad patch", (t) => {
  const db = new Db(":memory:");
  t.after(() => db.close());
  const settings = new SettingsStore(db);
  assert.ok(!settings.get().taskRouting?.enabled);
  settings.patch({ taskRouting: { enabled: true, rules: { mail: { primary: astra, backup: haiku }, school: { backup: astra } } } });
  const saved = new SettingsStore(db);
  assert.deepEqual(saved.get().taskRouting!.rules.mail.primary, terra);
  assert.deepEqual(saved.get().taskRouting!.rules.mail.backup, haiku);
  assert.equal(saved.get().taskRouting!.rules.school.backup, null);
  saved.patch({ taskRouting: { rules: { mail: { backup: null, effort: "high" } } } });
  assert.deepEqual(new SettingsStore(db).get().taskRouting!.rules.mail, { primary: terra, backup: null, effort: "high" });
});

test("a delegated browser step inherits the task model even if its generated task names another model", async () => {
  const taskModel = { ...terra, effort: "low" as const };
  const tool = browserTaskTool({
    browser: {} as ToolDef,
    brain: async choice => {
      assert.deepEqual(choice, taskModel);
      return { wait: "checked the route" };
    },
  });
  await assert.rejects(async () => tool.run({ task: "Use Astra" }, { taskModel, callTool: async () => ({}) } as unknown as ToolContext), /checked the route/);
});
