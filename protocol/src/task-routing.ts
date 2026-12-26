/** Shared by the core and the offline tester in Settings. Only the user's request can
 * select a model. A page, a tool result or a generated subtask cannot change the policy. */
import type { ProviderInfo } from "./index.ts";

export const taskNames = {
  mail: "Email",
  school: "Homework",
  browse: "Everyday browsing",
  complex: "Complex browsing",
  other: "General chat",
};
export type TaskKind = keyof typeof taskNames;
export const taskKinds = Object.keys(taskNames) as TaskKind[];
export type TaskModel = { provider: "codex" | "claude"; model: string };
export type TaskEffort = "low" | "medium" | "high";
export interface TaskRule {
  primary: TaskModel;
  effort: TaskEffort;
  /** null means stop and let the user choose. */
  backup: TaskModel | null;
}
export interface TaskRouting {
  enabled: boolean;
  rules: Record<TaskKind, TaskRule>;
}

export function defaultTaskRouting(): TaskRouting {
  const rule = (effort: TaskEffort, model = "gpt-6.1-terra"): TaskRule => ({ primary: { provider: "codex", model }, effort, backup: null });
  return { enabled: false, rules: {
    mail: rule("low"), school: rule("high"), browse: rule("medium"),
    complex: rule("high", "gpt-6.3-astra"), other: rule("medium"),
  } };
}

export const protectedTask = (kind: TaskKind) => kind === "mail" || kind === "school";
export function allowedTaskModel(kind: TaskKind, m?: TaskModel | null): m is TaskModel {
  return !!m && (m.provider === "codex" || m.provider === "claude") && typeof m.model === "string" &&
    /^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(m.model) && !(protectedTask(kind) && /astra/i.test(m.model));
}
export const sameTaskModel = (a: TaskModel, b: TaskModel) => a.provider === b.provider && a.model === b.model;

export function sanitizeTaskRouting(input: TaskRouting): TaskRouting {
  const out = defaultTaskRouting();
  out.enabled = input?.enabled === true;
  for (const kind of taskKinds) {
    const rule = input?.rules?.[kind];
    if (!rule) continue;
    const saved = out.rules[kind];
    const { primary, effort, backup } = rule;
    if (allowedTaskModel(kind, primary)) saved.primary = { provider: primary.provider, model: primary.model };
    if (effort === "low" || effort === "medium" || effort === "high") saved.effort = effort;
    if (allowedTaskModel(kind, backup) && !sameTaskModel(saved.primary, backup)) saved.backup = { provider: backup.provider, model: backup.model };
  }
  return out;
}

const mail = /\b(e[- ]?mails?|mails?|inbox(?:es)?|gmail|outlook|unread messages?|proton ?mail|mailbox|newsletters?|mail\.google\.com)\b/i;
const school = /\b(home\s*r?work|assignments?|problem sets?|coursework|schoolwork|worksheets?|essays?|hw|school|classroom|college|studying|study guide|quizzes|quiz|canvas|blackboard|moodle|instructure|course portal|schoology|gradescope)\b/i;
const web = /\b(brows(?:e|ing|er)|internet|online|chrome|web(?:\s?(?:pages?|sites?))?|tabs?|sites?|pages?|articles?|urls?|links?|bookmarks?|listings?|fares?|airlines?|flights?|hotels?|search|google|look up|shop|shopping|login|log in|sign in|compare prices|return policies|check prices)\b|https?:\/\/|\b[a-z0-9][a-z0-9-]{0,62}\.(com|edu|org|net)\b/i;
const complex = /\b(compar\w*|contrast|cross[- ]?check|reconcile|verif\w*|rank|research|against|multiple|across|several|multi[- ]?step|both|(?:two|three|four|five|\d+)\s+(?:open\s+)?(?:sites?|tabs?|pages?|links?|sources?)|and then|find the best)\b/i;
const follow = /^(?:(?:ok(?:ay)?|please|now|and|then|also|can you|could you)[ ,]+)*(?:(?:open|read|show|explain|summari[sz]e|check|compare|do|walk me through|answer|solve|click|go to|continue|finish|reply to|respond to|forward|expand on|rewrite|send|delete|try|help me with)\s+(?:me\s+)?(?:the\s+)?(?:first|second|third|fourth|last|other|next|same|previous|remaining|one|it|them|those|these|that|this|#?\d+)|(?:which|what|how|tell me more|what about|how about)\b.*\b(?:those|them|it|that|these|ones?|next|second|other)|(?:go on|keep going|continue|yes|do it|try again|why|more|next|what else|reply|send it|what about the rest)[.!? ]*$)/i;
const named = /^(?:please )?(?:use|switch to|try)\s+((?:gpt[- ]?6\.\d+[- ]?)?(?:terra|astra)|(?:claude )?(?:haiku|sonnet|opus))\b/i;

export interface TaskMatch { kind: TaskKind; continued: boolean; requested?: string }
export function matchTask(text: string, previous?: TaskKind, browser = false, hint = ""): TaskMatch {
  const request = text.trim().replace(/\s+/g, " ");
  const name = named.exec(request);
  const body = name ? request.slice(name[0].length).replace(/^[, .:-]*(?:to |for )?/i, "") : request;
  const continuing = previous && (follow.test(body) ||
    (protectedTask(previous) && /\b(?:the sender|the attachment|those quotes|my answer|that problem|each problem|the next question|reply to (?:her|him|them))\b/i.test(body)));
  // Hints such as attachment names and the address of the active tab may only
  // restrict the model, never request a particular model or more effort.
  const browsing = browser || ((web.test(body) || BROWSER.test(body)) && !NOT.test(body));
  let kind: TaskKind;
  if (mail.test(body) || mail.test(hint)) kind = "mail";
  else if (school.test(body) || school.test(hint)) kind = "school";
  else if (continuing && previous && protectedTask(previous)) kind = previous;
  else if ((browsing || (continuing && previous === "browse")) && complex.test(body)) kind = "complex";
  else if (continuing && previous && previous !== "other") kind = previous;
  else if (browsing) kind = "browse";
  else kind = "other";
  return { kind, continued: !!continuing && kind === previous, ...(name ? { requested: name[1]!.toLowerCase().replace(/ /g, "-") } : {}) };
}

export function taskModelReady(m: TaskModel, info?: ProviderInfo): boolean {
  if (!info?.available || info.id !== m.provider || !info.models.some(x => x.id === m.model)) return false;
  return m.provider !== "claude" || !info.accounts?.length || info.accounts.some(a =>
    a.signedIn && (!a.limitedUntil || a.limitedUntil <= Date.now()) && (!a.models?.length || a.models.includes(m.model)));
}
export type TaskDecision = { choice: TaskModel; effort: TaskEffort; backup: boolean } | { error: string };

export function decideTask(match: TaskMatch, rule: TaskRule, providers: ProviderInfo[], override?: TaskModel, simulateOffline = false): TaskDecision {
  const { kind, requested } = match;
  let first = override ?? rule.primary;
  if (requested) {
    const alias = requested.replace(/^claude-/, "");
    const provider = /terra|astra/.test(alias) ? "codex" : "claude";
    const matches = (id: string) => id === alias || id.endsWith("-" + alias) || id.startsWith("claude-" + alias + "-");
    const model = first.provider === provider && matches(first.model) ? first.model :
      providers.find(p => p.id === provider)?.models.find(m => matches(m.id))?.id;
    first = { provider, model: model ?? alias };
  }
  if (!allowedTaskModel(kind, first)) return { error: "Astra is excluded for this task. Choose another model or remove the one-time request." };
  const ready = (m: TaskModel) => taskModelReady(m, providers.find(p => p.id === m.provider));
  if (!simulateOffline && ready(first)) return { choice: first, effort: rule.effort, backup: false };
  if (!override && !requested && allowedTaskModel(kind, rule.backup) && !sameTaskModel(first, rule.backup) && ready(rule.backup))
    return { choice: rule.backup, effort: rule.effort, backup: true };
  return { error: first.model + " is unavailable for " + taskNames[kind].toLowerCase() + ". Choose another model with Try again, or change Models by task in Settings." };
}

const BROWSER = /\b(chrome|(?:the )?page (?:i'm|i am) (?:on|reading|looking at)|fill (?:this|it) (?:in|out)|fill (?:out|in) (?:this|the|that) form|browser|web ?browser|tabs?|web ?page|this (?:page|site|website|article|tab|video|listing|product)|that (?:page|site|website|tab)|websites?|bookmarks?|log ?in ?to|sign ?in ?to|(?:log|sign) me (?:in|on)(?:to)?|proton pass)\b/i;
const SCREEN = /\b(my (?:screen|desktop|monitors?|computer|pc|laptop)|on (?:the |my )?screen|screenshot|this window|that window|the window|click|double[- ]click|right[- ]click|scroll|drag|type (?:it|this|that|in|into)|press (?:the |enter|tab|escape)|use (?:my|the) (?:computer|pc|mouse|keyboard|screen)|drive my (?:pc|computer)|on my (?:pc|computer) for me|(?:rename|move|sort|organi[sz]e) (?:these|those|the|my) files in|take (?:over|control)|computer use)\b/i;
const APPS = /\b(?:in|into|on|open|using|with) (?:notepad|excel|word|control panel|powerpoint|outlook|explorer|file explorer|settings|steam|discord|spotify|photoshop|vs ?code|visual studio|teams|slack|obs|paint)\b/i;
/** "remind me to open the browser tab" / "what's a browser" are still requests; but plain talk about tabs of a guitar
 *  song or a "screen door" is rare enough. These phrases are never screen or browser work. */
const NOT = /\b((?:guitar|bass|drum|ukulele) tabs?|tabs? (?:of|for) (?:a |the )?(?:song|guitar|bass)|screen ?time|screen door|sunscreen|screenplay|bar tab)\b/i;

export function asksForScreenOrBrowser(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 4000) return false;
  if (NOT.test(t)) return false;
  return BROWSER.test(t) || SCREEN.test(t) || APPS.test(t);
}

/** General chat respects the conversation picker. Screen control keeps its own controller. */
export function usesTaskRule(match: TaskMatch, text: string, pinned = false): boolean {
  return match.kind !== "other" || !!match.requested || (!pinned && !asksForScreenOrBrowser(text));
}
