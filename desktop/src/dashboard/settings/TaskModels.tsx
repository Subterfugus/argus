import { useState } from "react";
import { ArrowRight, CornerDownRight, LockKeyhole, RotateCcw } from "lucide-react";
import {
  allowedTaskModel, decideTask, defaultTaskRouting, matchTask, protectedTask, sameTaskModel,
  sanitizeTaskRouting, taskKinds, taskModelReady, taskNames, usesTaskRule,
  type TaskKind, type TaskModel, type TaskRule,
} from "@jarvis/protocol";
import { Button, Select, Switch, cx } from "@/components/ui";
import { patchSettings, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import "./task-models.css";

const examples = [
  ["Read a page", "Summarize the article in my current browser tab."],
  ["Compare sites", "Compare fares on three airline sites and verify their baggage fees."],
  ["Gmail", "Open Gmail in Chrome and compare the two hotel quotes in my inbox."],
  ["Homework", "Compare the sources in three browser tabs for my homework on Canvas."],
] as const;

const followUps = {
  mail: "Open the second one and check the dates.",
  school: "Now walk me through the second problem step by step.",
  browse: "Open the next link and summarize it, too.",
  complex: "Which of those options is the best value, including fees?",
  other: "Can you explain that in a different way?",
};
const reasons = {
  mail: "Email takes priority over browsing. Astra is excluded.",
  school: "Homework takes priority over browsing. Astra is excluded.",
  browse: "Reading a page or looking something up uses everyday browsing.",
  complex: "This looks like a comparison or a multi-step web task.",
  other: "No specific task matched. A manually selected chat model still applies.",
};

const key = (m: TaskModel) => m.provider + ":" + m.model;
const label = (id: string) => id.replace(/^gpt-([\d.]+)-([a-z])/, (_, v, initial) => "GPT-" + v + " " + initial.toUpperCase());

export function TaskModels() {
  const saved = useJarvis(s => s.settings?.taskRouting);
  // A first optimistic settings patch can contain just one field.
  const routing = saved ? sanitizeTaskRouting(saved) : defaultTaskRouting();
  const providers = useJarvis(s => s.providers);
  const [text, setText] = useState<string>(examples[1][1]);
  const [previous, setPrevious] = useState<TaskKind>();
  const [offline, setOffline] = useState(false);
  const [expanded, setExpanded] = useState(routing.enabled);
  const match = matchTask(text, previous);
  const active = text.trim() && usesTaskRule(match, text) ? match.kind : undefined;
  const result = active && decideTask(match, routing.rules[active], providers, undefined, offline);

  const available = new Map<string, TaskModel>();
  const names = new Map<string, string>();
  for (const p of providers) {
    if (p.id !== "claude" && p.id !== "codex") continue;
    for (const m of p.models) {
      const model = { provider: p.id, model: m.id } as TaskModel;
      names.set(key(model), m.label);
      if (taskModelReady(model, p)) available.set(key(model), model);
    }
  }
  const name = (model: TaskModel) => names.get(key(model)) || label(model.model);
  const update = (kind: TaskKind, patch: Partial<TaskRule>) =>
    void patchSettings({ taskRouting: { rules: { [kind]: patch } } });
  const pick = (kind: TaskKind, field: "primary" | "backup") => {
    const { primary, backup } = routing.rules[kind];
    const value = field === "primary" ? primary : backup;
    const unavailable = value && !available.has(key(value));
    return (
      <label>
        <span>{field === "primary" ? "Primary model" : "If unavailable"}</span>
        <Select
          aria-label={taskNames[kind] + (field === "primary" ? " primary model" : " backup")}
          title={unavailable ? name(value) + " is unavailable" : undefined}
          value={value ? key(value) : ""}
          onChange={e => {
            const model = available.get(e.target.value);
            if (field === "backup") update(kind, { backup: model ?? null });
            else if (model) update(kind, { primary: model, ...(backup && sameTaskModel(backup, model) ? { backup: null } : {}) });
          }}
        >
          {field === "backup" && <option value="">Ask me</option>}
          {unavailable && <option disabled value={key(value)}>{name(value)} · unavailable</option>}
          {[...available.values()].map(m => allowedTaskModel(kind, m) && (field === "primary" || !sameTaskModel(m, primary)) &&
            <option key={key(m)} value={key(m)}>{name(m)}</option>)}
        </Select>
      </label>
    );
  };
  const newRequest = (value: string) => { setPrevious(undefined); setText(value); };
  const missing = taskKinds.filter(k => !available.has(key(routing.rules[k].primary)));
  return (
    <Group title="Models by task" description="Choose which cloud model answers and runs browser actions. Rules apply one request at a time.">
      <Row label="Models by task" hint="Email and homework exclude Astra, including backups." more="The backup applies only before work starts. Ask me pauses the request so you can choose a model with Try again. Screen control, locked phones, calls and instant commands keep their own behavior.">
        <Switch label="Models by task" checked={routing.enabled} onChange={enabled => {
          setExpanded(true);
          void patchSettings({ taskRouting: { enabled } });
        }} />
      </Row>
      {!routing.enabled && !expanded ? (
        <div className="task-models__bar"><Button size="sm" onClick={() => setExpanded(true)}>Preview and edit rules</Button></div>
      ) : (
        <div className="task-models">
          {missing.length > 0 && <p className="task-models__note">Primary model unavailable for {missing.map(k => taskNames[k]).join(", ")}. Choose a listed model or check Accounts below.</p>}
          {taskKinds.map(kind => (
            <div key={kind} className={cx("task-models__row", kind === active && "is-match")}>
              <div>{taskNames[kind]}{protectedTask(kind) && <small><LockKeyhole size={11} /> No Astra</small>}</div>
              {pick(kind, "primary")}
              <label>
                <span>Effort</span>
                <Select aria-label={taskNames[kind] + " effort"} value={routing.rules[kind].effort} onChange={e => update(kind, { effort: e.target.value as TaskRule["effort"] })}>
                  <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
                </Select>
              </label>
              {pick(kind, "backup")}
            </div>
          ))}
          <div className="task-models__bar">
            <span>{routing.enabled ? "Changes apply to the next request." : "Rules are saved but turned off."}</span>
            <Button size="sm" variant="ghost" icon={<RotateCcw size={13} />} onClick={() => void patchSettings({ taskRouting: { rules: defaultTaskRouting().rules } })}>Reset rules</Button>
          </div>
          <div className="task-models__test">
            <strong>Try a request</strong>
            <p>This preview stays on this device. It won’t call a model or open a page. Start with “Use Terra” to try a one-time choice.</p>
            <div className="task-models__choices">
              {examples.map(([title, prompt]) => <Button size="sm" key={title} aria-pressed={text === prompt} onClick={() => newRequest(prompt)}>{title}</Button>)}
              <Button size="sm" icon={<CornerDownRight size={13} />} disabled={!active} onClick={() => {
                if (active) { setPrevious(active); setText(followUps[active]); }
              }}>Follow up</Button>
              <Button size="sm" variant="ghost" onClick={() => newRequest("")}>New task</Button>
            </div>
            {previous && <small>Continuing · {taskNames[previous]}</small>}
            <textarea className="text-area" rows={2} aria-label="Test a request" value={text} placeholder="Enter a request…" onChange={e => setText(e.target.value)} />
            <label className="task-models__offline">
              <input type="checkbox" checked={offline} onChange={e => setOffline(e.target.checked)} /> Primary model unavailable
            </label>
            <div role="status" className="task-models__result">
              {result && active ? <>
                <strong>{taskNames[active]} <ArrowRight size={14} /> {"error" in result ? "Ask me first" : name(result.choice) + " · " + result.effort + " effort" + (result.backup ? " · backup" : "")}</strong>
                <p>{"error" in result ? result.error : (match.requested ? "One-time choice. " : "") + (match.continued ? "This follow-up keeps the previous task’s rule." : reasons[active])}</p>
              </> : text.trim() ? "Screen control keeps the existing Claude controller." : "Type a request to test a rule."}
            </div>
          </div>
        </div>
      )}
    </Group>
  );
}
