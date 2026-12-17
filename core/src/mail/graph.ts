/**
 * Microsoft Graph (v1.0) mail and calendar behind the shared interface: Outlook.com / Hotmail / Live and work or
 * school accounts alike. Bodies are asked for as text (Prefer: outlook.body-content-type="text"), times in UTC
 * (Prefer: outlook.timezone="UTC"). New mail comes from the inbox's delta query.
 */
import { fmtYmd, toEpoch, wallOf } from "../calendar/zone.ts";
import { api, mapLimit, type ApiDeps } from "./http.ts";
import { draftNewText, draftParts } from "./text.ts";
import { MailError, type AcctEvent, type Addr, type AttachmentFile, type CalProvider, type Draft, type DraftSpec, type EventInput, type MailChanges, type MailMessage, type MailProvider, type MailQuery, type MailSummary, type Response3 } from "./types.ts";

export const GRAPH = "https://graph.microsoft.com/v1.0";

const WELL_KNOWN: Record<string, string> = { inbox: "inbox", sent: "sentitems", drafts: "drafts", trash: "deleteditems", deleted: "deleteditems", spam: "junkemail", junk: "junkemail", archive: "archive" };
const SUMMARY_FIELDS = "id,conversationId,from,toRecipients,subject,receivedDateTime,bodyPreview,isRead,categories,hasAttachments,parentFolderId";
const FILE_ATTACHMENT = "#microsoft.graph.fileAttachment";
const TEXT = { prefer: 'outlook.body-content-type="text"' };

interface GAddr {
  emailAddress?: { name?: string; address?: string };
}
const addr = (a: GAddr | undefined): Addr | null => (a?.emailAddress?.address ? { email: a.emailAddress.address, ...(a.emailAddress.name && a.emailAddress.name !== a.emailAddress.address ? { name: a.emailAddress.name } : {}) } : null);
const addrs = (l: GAddr[] | undefined): Addr[] => (l ?? []).map(addr).filter((a): a is Addr => !!a);
const recips = (l: Addr[]) => l.map((a) => ({ emailAddress: { address: a.email, ...(a.name ? { name: a.name } : {}) } }));
const odataStr = (s: string) => `'${s.replace(/'/g, "''")}'`;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** KQL for $search (Graph can't combine $search with $filter, so everything goes in here). */
export function graphSearch(q: MailQuery): string | null {
  const parts: string[] = [];
  const kq = (s: string) => s.replace(/["\\]/g, "").trim();
  if (q.from) parts.push(`from:${kq(q.from)}`);
  if (q.to) parts.push(`to:${kq(q.to)}`);
  if (q.subject) parts.push(`subject:${kq(q.subject)}`);
  if (q.hasAttachment) parts.push("hasattachment:true");
  if (q.text?.trim()) parts.push(kq(q.text));
  if (!parts.length) return null;
  if (q.after) parts.push(`received>=${new Date(q.after).toISOString().slice(0, 10)}`);
  if (q.before) parts.push(`received<${new Date(q.before).toISOString().slice(0, 10)}`);
  return `"${parts.join(" ")}"`;
}

/** $filter when there's no free text: receivedDateTime first so it matches the $orderby (Graph insists). */
export function graphFilter(q: MailQuery): string {
  const f = [`receivedDateTime ge ${iso(q.after ?? Date.UTC(1990, 0, 1))}`];
  if (q.before) f.push(`receivedDateTime lt ${iso(q.before)}`);
  if (q.unread) f.push("isRead eq false");
  if (q.hasAttachment) f.push("hasAttachments eq true");
  return f.join(" and ");
}

function summary(m: any, account: string): MailSummary {
  return {
    id: String(m.id),
    threadId: String(m.conversationId ?? m.id),
    account,
    from: addr(m.from) ?? addr(m.sender) ?? { email: "unknown" },
    to: addrs(m.toRecipients),
    subject: m.subject ?? "",
    date: Date.parse(m.receivedDateTime ?? m.sentDateTime ?? "") || 0,
    snippet: String(m.bodyPreview ?? "").slice(0, 300),
    unread: m.isRead === false,
    labels: Array.isArray(m.categories) ? m.categories : [],
    hasAttachments: !!m.hasAttachments,
  };
}

export function parseGraph(m: any, account: string): MailMessage {
  const h = new Map(((m.internetMessageHeaders ?? []) as { name: string; value: string }[]).map((x) => [x.name.toLowerCase(), x.value]));
  const text = String(m.body?.content ?? m.bodyPreview ?? "").replace(/\r\n?/g, "\n").trim();
  return {
    ...summary(m, account),
    cc: addrs(m.ccRecipients),
    replyTo: addrs(m.replyTo),
    text,
    ...(m.internetMessageId ? { messageId: String(m.internetMessageId) } : {}),
    ...(h.get("references") ? { references: h.get("references")! } : {}),
    bulk: h.has("list-unsubscribe") || h.has("list-id") || /bulk|list/i.test(h.get("precedence") ?? "") || m.inferenceClassification === "other",
    attachments: ((m.attachments ?? []) as { name?: string; size?: number; contentType?: string }[]).map((a) => ({ name: a.name ?? "attachment", size: a.size ?? 0, mime: a.contentType ?? "" })),
  };
}

export class GraphProvider implements MailProvider, CalProvider {
  readonly kind = "microsoft" as const;
  private folders = new Map<string, string>();

  constructor(
    private d: ApiDeps,
    readonly account: string,
    private me: string,
    private zone: () => string = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    private now: () => number = Date.now,
  ) {}

  private req = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => api(this.d, method, path.startsWith("https://") ? path : `${GRAPH}${path}`, { ...(body === undefined ? {} : { body }), ...(headers ? { headers } : {}) });

  /** A folder's path segment: well-known names as-is, others looked up (or created) by display name. */
  private async folder(name: string, create: boolean): Promise<string> {
    const k = name.trim().toLowerCase();
    if (WELL_KNOWN[k]) return WELL_KNOWN[k];
    const hit = this.folders.get(k);
    if (hit) return hit;
    const r = await this.req("GET", `/me/mailFolders?$top=100&$select=id,displayName`);
    for (const f of r?.value ?? []) this.folders.set(String(f.displayName).toLowerCase(), String(f.id));
    const again = this.folders.get(k);
    if (again) return again;
    if (!create) throw new MailError(`There's no folder called "${name}".`);
    const made = await this.req("POST", "/me/mailFolders", { displayName: name.trim() });
    this.folders.set(k, String(made.id));
    return String(made.id);
  }

  async search(q: MailQuery): Promise<{ items: MailSummary[]; next?: string }> {
    const top = Math.min(50, Math.max(1, q.limit ?? 15));
    let url: string;
    if (q.pageToken) {
      if (!q.pageToken.startsWith(`${GRAPH}/`)) throw new MailError("That page of results has expired; search again.");
      url = q.pageToken;
    } else {
      const f = (q.folder ?? "inbox").trim().toLowerCase();
      const base = f === "all" ? "/me/messages" : `/me/mailFolders/${encodeURIComponent(await this.folder(f, false))}/messages`;
      const p = new URLSearchParams({ $top: String(top), $select: SUMMARY_FIELDS });
      const s = graphSearch(q);
      if (s) p.set("$search", s);
      else {
        p.set("$filter", graphFilter(q));
        p.set("$orderby", "receivedDateTime desc");
      }
      url = `${GRAPH}${base}?${p}`;
    }
    const r = await this.req("GET", url, undefined, TEXT);
    let items = ((r?.value ?? []) as any[]).map((m) => summary(m, this.account));
    // $search can't also filter on read state.
    if (q.unread && graphSearch(q)) items = items.filter((m) => m.unread);
    return { items, ...(r?.["@odata.nextLink"] ? { next: String(r["@odata.nextLink"]) } : {}) };
  }

  async message(id: string): Promise<MailMessage> {
    const m = await this.req("GET", `/me/messages/${encodeURIComponent(id)}?$select=${SUMMARY_FIELDS},ccRecipients,replyTo,body,internetMessageId,internetMessageHeaders,inferenceClassification&$expand=attachments($select=name,size,contentType)`, undefined, TEXT);
    return parseGraph(m, this.account);
  }

  /** File attachments only: an attached Outlook item and a cloud link (referenceAttachment, a URL) are left out. */
  async files(id: string): Promise<AttachmentFile[]> {
    const files: AttachmentFile[] = [];
    let url = `${GRAPH}/me/messages/${encodeURIComponent(id)}/attachments?$select=id,name,contentType,size`;
    for (let page = 0; page < 10; page++) {
      const r = await this.req("GET", url);
      for (const a of r?.value ?? []) {
        if (a?.["@odata.type"] !== FILE_ATTACHMENT || !a.id) continue;
        files.push({ ref: String(a.id), name: String(a.name ?? "attachment"), mime: String(a.contentType ?? "").toLowerCase(), size: Number(a.size) || 0 });
      }
      const next = r?.["@odata.nextLink"];
      if (!next) return files;
      if (typeof next !== "string" || !next.startsWith(`${GRAPH}/`)) break;
      url = next;
    }
    throw new MailError("Couldn't list all the message's attachments.");
  }

  async fileBytes(id: string, file: AttachmentFile, max: number): Promise<Buffer> {
    if (!file.ref) throw new MailError("That attachment couldn't be fetched.");
    const a = await this.req("GET", `/me/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(file.ref)}`);
    if (a?.["@odata.type"] !== FILE_ATTACHMENT || typeof a.contentBytes !== "string") throw new MailError(`"${file.name}" isn't a file Argus can save.`);
    if (a.contentBytes.length > Math.ceil((max * 4) / 3) + 4) throw new MailError(`"${file.name}" is too big.`);
    const data = Buffer.from(a.contentBytes, "base64");
    if (data.length > max) throw new MailError(`"${file.name}" is too big.`);
    return data;
  }

  async thread(threadId: string): Promise<MailMessage[]> {
    const p = new URLSearchParams({ $filter: `conversationId eq ${odataStr(threadId)}`, $top: "50", $select: `${SUMMARY_FIELDS},ccRecipients,replyTo,body,internetMessageId` });
    const r = await this.req("GET", `/me/messages?${p}`, undefined, TEXT);
    return ((r?.value ?? []) as any[]).map((m) => parseGraph(m, this.account)).sort((a, b) => a.date - b.date);
  }

  async createDraft(spec: DraftSpec): Promise<Draft> {
    const p = draftParts(spec, this.me, this.zone());
    let r: any;
    if (spec.kind === "new" || !spec.base) {
      if (!p.to.length && !p.cc.length && !p.bcc.length) throw new MailError("Who should it go to?");
      r = await this.req("POST", "/me/messages", { subject: p.subject, body: { contentType: "Text", content: p.text }, toRecipients: recips(p.to), ccRecipients: recips(p.cc), bccRecipients: recips(p.bcc) });
    } else {
      // Outlook builds the reply itself (threading, quoting); the new text goes above the original as `comment`.
      const action = spec.kind === "reply" ? "createReply" : spec.kind === "replyAll" ? "createReplyAll" : "createForward";
      if (spec.kind === "forward" && !p.to.length) throw new MailError("Who should it be forwarded to?");
      const message: Record<string, unknown> = {};
      if (spec.to?.length || spec.kind === "forward") message.toRecipients = recips(p.to);
      if (spec.cc) message.ccRecipients = recips(p.cc);
      if (spec.bcc?.length) message.bccRecipients = recips(p.bcc);
      r = await this.req("POST", `/me/messages/${encodeURIComponent(spec.base.id)}/${action}`, { comment: spec.body.trim(), ...(Object.keys(message).length ? { message } : {}) });
    }
    return { id: String(r.id), account: this.account, to: addrs(r.toRecipients).length ? addrs(r.toRecipients) : p.to, cc: addrs(r.ccRecipients).length ? addrs(r.ccRecipients) : p.cc, bcc: p.bcc, subject: r.subject ?? p.subject, body: spec.body.trim(), ...(r.conversationId ? { threadId: String(r.conversationId) } : {}) };
  }

  async getDraft(id: string): Promise<Draft> {
    const m = await this.req("GET", `/me/messages/${encodeURIComponent(id)}?$select=id,conversationId,subject,toRecipients,ccRecipients,bccRecipients,body,isDraft`, undefined, TEXT);
    if (m?.isDraft === false) throw new MailError("That message was already sent.");
    return { id, account: this.account, to: addrs(m.toRecipients), cc: addrs(m.ccRecipients), bcc: addrs(m.bccRecipients), subject: m.subject ?? "", body: draftNewText(String(m.body?.content ?? "")), ...(m.conversationId ? { threadId: String(m.conversationId) } : {}) };
  }

  async sendDraft(id: string): Promise<void> {
    await this.req("POST", `/me/messages/${encodeURIComponent(id)}/send`, {});
  }

  async deleteDraft(id: string): Promise<void> {
    await this.req("DELETE", `/me/messages/${encodeURIComponent(id)}`);
  }

  private async moveTo(ids: string[], dest: string): Promise<void> {
    await mapLimit(ids, 4, (id) => this.req("POST", `/me/messages/${encodeURIComponent(id)}/move`, { destinationId: dest }));
  }

  archive(ids: string[]): Promise<void> {
    return this.moveTo(ids, "archive");
  }

  trash(ids: string[]): Promise<void> {
    return this.moveTo(ids, "deleteditems");
  }

  async markRead(ids: string[], read: boolean): Promise<void> {
    await mapLimit(ids, 4, (id) => this.req("PATCH", `/me/messages/${encodeURIComponent(id)}`, { isRead: read }));
  }

  async move(ids: string[], folder: string): Promise<void> {
    await this.moveTo(ids, await this.folder(folder, true));
  }

  async label(ids: string[], label: string, add: boolean): Promise<void> {
    await mapLimit(ids, 4, async (id) => {
      const m = await this.req("GET", `/me/messages/${encodeURIComponent(id)}?$select=categories`);
      const cur: string[] = Array.isArray(m?.categories) ? m.categories : [];
      const has = cur.some((c) => c.toLowerCase() === label.toLowerCase());
      if (add === has) return;
      await this.req("PATCH", `/me/messages/${encodeURIComponent(id)}`, { categories: add ? [...cur, label] : cur.filter((c) => c.toLowerCase() !== label.toLowerCase()) });
    });
  }

  /** Cursor = JSON {link: the deltaLink, since: newest receivedDateTime seen}. Delta also reports changed messages
   *  (read, moved); only ones received since the last look count as new. */
  async changes(cursor: string | undefined): Promise<MailChanges> {
    let c: { link: string; since: number; newest?: number; baseline?: boolean } | null = null;
    try {
      c = cursor ? JSON.parse(cursor) : null;
    } catch {}
    const start = this.now();
    let url = c?.link && c.link.startsWith(`${GRAPH}/`) ? c.link : `${GRAPH}/me/mailFolders/inbox/messages/delta?${new URLSearchParams({ $select: "id,receivedDateTime,isRead", $filter: `receivedDateTime ge ${iso(start - 60_000)}` })}`;
    const added: string[] = [];
    const baseline = !c || !!c.baseline;
    const since = c?.since ?? start;
    let newest = c?.newest ?? since;
    let link = "";
    for (let i = 0; i < 20; i++) {
      let r: any;
      try {
        r = await this.req("GET", url, undefined, { prefer: "odata.maxpagesize=50" });
      } catch (e) {
        // The delta token expired (410 / syncStateNotFound): start a new baseline.
        if (c && e instanceof MailError && (e.status === 410 || e.status === 400)) return this.changes(undefined);
        throw e;
      }
      for (const m of r?.value ?? []) {
        if (m["@removed"]) continue;
        const at = Date.parse(m.receivedDateTime ?? "") || 0;
        if (!baseline && at >= since - 60_000 && !added.includes(m.id)) added.push(String(m.id));
        if (at > newest) newest = at;
      }
      if (r?.["@odata.nextLink"]) url = r["@odata.nextLink"];
      else {
        link = String(r?.["@odata.deltaLink"] ?? "");
        break;
      }
    }
    // On the page limit, keep the original cutoff: the next page may have older messages.
    const next = link ? { link, since: newest } : { link: url, since, newest, baseline };
    return { cursor: JSON.stringify(next), added };
  }

  // ───────────── Outlook calendar ─────────────

  async calendars(): Promise<{ id: string; name: string; primary: boolean; canWrite: boolean }[]> {
    const r = await this.req("GET", "/me/calendars?$select=id,name,isDefaultCalendar,canEdit&$top=50");
    return ((r?.value ?? []) as any[]).map((c) => ({ id: String(c.id), name: String(c.name ?? "Calendar"), primary: !!c.isDefaultCalendar, canWrite: c.canEdit !== false }));
  }

  private toEvent(e: any, calendarName = "Outlook"): AcctEvent {
    const allDay = !!e.isAllDay;
    const t = (x: { dateTime?: string } | undefined): number => {
      const s = String(x?.dateTime ?? "");
      if (allDay) {
        const [y, m, d] = s.slice(0, 10).split("-").map(Number);
        return toEpoch({ y, m, d }, this.zone());
      }
      return Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s}Z`);
    };
    const resp = String(e.responseStatus?.response ?? "");
    const loc: string | undefined = e.location?.displayName || undefined;
    return {
      id: String(e.id),
      calendarId: String(e.calendar?.id ?? "default"),
      calendarName,
      title: e.subject || "(no title)",
      start: t(e.start),
      end: t(e.end),
      allDay,
      ...(loc ? { location: loc } : {}),
      ...(e.bodyPreview ? { notes: String(e.bodyPreview).slice(0, 500) } : {}),
      ...(addr(e.organizer) ? { organizer: addr(e.organizer)! } : {}),
      isOrganizer: !!e.isOrganizer,
      attendees: (e.attendees ?? []).length,
      ...(resp && resp !== "none" ? { myResponse: resp === "organizer" || resp === "accepted" ? "accepted" : resp === "declined" ? "declined" : resp === "tentativelyAccepted" ? "tentative" : "needsAction" } : {}),
      cancelled: !!e.isCancelled,
      updated: Date.parse(e.lastModifiedDateTime ?? "") || 0,
      online: !!e.isOnlineMeeting || /teams\.microsoft|zoom\.us|meet\.google/i.test(loc ?? ""),
      ...(typeof e.isReminderOn === "boolean" ? { reminders: e.isReminderOn && Number.isFinite(e.reminderMinutesBeforeStart) ? [Math.max(0, Math.round(e.reminderMinutesBeforeStart))] : [] } : {}),
    };
  }

  async events(from: number, to: number): Promise<AcctEvent[]> {
    const out: AcctEvent[] = [];
    let url = `${GRAPH}/me/calendarView?${new URLSearchParams({ startDateTime: iso(from), endDateTime: iso(to), $top: "100", $select: "id,subject,start,end,isAllDay,isCancelled,location,organizer,attendees,responseStatus,isOrganizer,lastModifiedDateTime,isOnlineMeeting,bodyPreview,isReminderOn,reminderMinutesBeforeStart" })}`;
    for (let i = 0; i < 10 && url; i++) {
      const r = await this.req("GET", url, undefined, { prefer: 'outlook.timezone="UTC"' });
      for (const e of r?.value ?? []) out.push(this.toEvent(e));
      url = r?.["@odata.nextLink"] ?? "";
    }
    return out.sort((a, b) => a.start - b.start);
  }

  private body(ev: EventInput): Record<string, unknown> {
    const b: Record<string, unknown> = {};
    if (ev.title !== undefined) b.subject = ev.title;
    if (ev.location !== undefined) b.location = { displayName: ev.location ?? "" };
    if (ev.notes !== undefined) b.body = { contentType: "Text", content: ev.notes ?? "" };
    if (ev.start !== undefined && ev.end !== undefined) {
      if (ev.allDay) {
        b.isAllDay = true;
        b.start = { dateTime: `${fmtYmd(wallOf(ev.start, ev.zone))}T00:00:00`, timeZone: ev.zone };
        b.end = { dateTime: `${fmtYmd(wallOf(ev.end, ev.zone))}T00:00:00`, timeZone: ev.zone };
      } else {
        b.isAllDay = false;
        b.start = { dateTime: iso(ev.start).replace("Z", ""), timeZone: "UTC" };
        b.end = { dateTime: iso(ev.end).replace("Z", ""), timeZone: "UTC" };
      }
    }
    return b;
  }

  async create(calendarId: string | undefined, ev: EventInput): Promise<AcctEvent> {
    const r = await this.req("POST", calendarId && calendarId !== "default" ? `/me/calendars/${encodeURIComponent(calendarId)}/events` : "/me/events", this.body(ev), { prefer: 'outlook.timezone="UTC"' });
    return this.toEvent(r);
  }

  async update(_calendarId: string, id: string, ev: EventInput): Promise<AcctEvent> {
    return this.toEvent(await this.req("PATCH", `/me/events/${encodeURIComponent(id)}`, this.body(ev), { prefer: 'outlook.timezone="UTC"' }));
  }

  async cancel(calendarId: string, id: string, note?: string): Promise<void> {
    const e = await this.req("GET", `/me/events/${encodeURIComponent(id)}?$select=isOrganizer,attendees`);
    if (!e?.isOrganizer) return this.respond(calendarId, id, "decline", note);
    if ((e.attendees ?? []).length) await this.req("POST", `/me/events/${encodeURIComponent(id)}/cancel`, { comment: note ?? "" });
    else await this.req("DELETE", `/me/events/${encodeURIComponent(id)}`);
  }

  async respond(_calendarId: string, id: string, answer: Response3, note?: string): Promise<void> {
    const action = answer === "accept" ? "accept" : answer === "decline" ? "decline" : "tentativelyAccept";
    await this.req("POST", `/me/events/${encodeURIComponent(id)}/${action}`, { comment: note ?? "", sendResponse: true });
  }
}
