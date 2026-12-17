import type { ActivityItem } from "@jarvis/protocol";

export const historyFilters = ["All sources", "Changes", "Phone", "Problems", "Notifications", "Coding", "Automations"] as const;
export type HistoryFilter = typeof historyFilters[number];

// Older cores saved these as plain notice text. Only live audio state can promote one to Needs attention.
export function micNotice(a: ActivityItem): boolean {
  return a.tool === "notice" && a.label.startsWith("No microphone is connected, so the PC's voice has only the call cable");
}

export function activitySource(a: ActivityItem): string {
  const t = a.tool;
  if (micNotice(a) || t === "voice_input") return "Voice";
  if (a.device || t.startsWith("phone_")) return "Phone";
  if (t.startsWith("t3_") || (t === "notice" && /^(Held: )?(An agent (needs you|finished|stopped)|“.+” (in .+ )?is (waiting for you|done)\.)/.test(a.label))) return "Coding";
  if (t === "notice") return "Notification";
  if (t.startsWith("automation")) return "Automations";
  if (t.startsWith("email") || t.startsWith("mail")) return "Mail";
  if (t.startsWith("lights")) return "Lights";
  if (t.startsWith("calendar")) return "Calendar";
  if (t.includes("timer") || t.includes("reminder") || t === "set_routine") return "Reminders";
  if (t === "list") return "Lists";
  if (t === "errand") return "Errands";
  if (t === "remember" || t === "forget") return "Memory";
  if (t.startsWith("money")) return "Money";
  if (t.startsWith("browser_")) return "Browser";
  return "PC";
}

export function matchesHistory(a: ActivityItem, filter: HistoryFilter, query: string, device?: string): boolean {
  const source = activitySource(a);
  const matches = filter === "All sources" || (filter === "Changes" && a.risk !== "safe")
    || (filter === "Problems" && (a.status === "error" || a.status === "denied" || micNotice(a)))
    || (filter === "Notifications" && a.tool === "notice") || filter === source;
  return matches && (!query || [a.label, a.detail, source, device, a.tool, a.status].some((s) => s?.toLowerCase().includes(query)));
}

export interface HistoryGroup {
  item: ActivityItem;
  entries: ActivityItem[];
}

/** Leave reversible actions and conversation links separate. Preserve each delivery's time and explanation. */
export function groupHistory(items: ActivityItem[]) {
  const dates = new Map<number, HistoryGroup[]>();
  const notices = new Map<string, HistoryGroup>();
  for (const a of items) {
    const day = new Date(a.at).setHours(0, 0, 0, 0);
    const key = a.tool === "notice" && !a.undoable && !a.conversationId
      ? JSON.stringify([day, a.status, a.device, a.label]) : null;
    const previous = key && notices.get(key);
    if (previous) {
      previous.entries.push(a);
      continue;
    }
    const group = { item: a, entries: [a] };
    if (key) notices.set(key, group);
    if (!dates.has(day)) dates.set(day, []);
    dates.get(day)!.push(group);
  }
  return dates;
}

/** An undo updates an old id in place. A live insert may race the initial page or the next older page. */
export function mergeHistory(current: ActivityItem[], incoming: ActivityItem[]) {
  const byId = new Map(current.map(a => [a.id, a]));
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => b.at - a.at);
}
