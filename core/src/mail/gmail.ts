/**
 * Gmail (REST v1) and Google Calendar (v3) behind the shared interface. Searches use Gmail's own query words
 * (from:, subject:, is:unread, after:<epoch s>); new mail is found with the history API from a stored historyId.
 */
import { fmtYmd, toEpoch, wallOf } from "../calendar/zone.ts";
import { api, mapLimit, type ApiDeps } from "./http.ts";
import { buildMime, draftNewText, draftParts, htmlToText, parseAddrs } from "./text.ts";
import { MailError, type AcctEvent, type AttachmentFile, type CalProvider, type Draft, type DraftSpec, type EventInput, type MailChanges, type MailMessage, type MailProvider, type MailQuery, type MailSummary, type Response3 } from "./types.ts";

export const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
export const GCAL = "https://www.googleapis.com/calendar/v3";

const FOLDER_Q: Record<string, string> = {
  inbox: "in:inbox",
  sent: "in:sent",
  drafts: "in:drafts",
  trash: "in:trash",
  spam: "in:spam",
  archive: "-in:inbox -in:sent -in:drafts -in:trash -in:spam",
  all: "",
};

const quoteQ = (s: string) => (/[\s()"]/.test(s) ? `"${s.replace(/"/g, "")}"` : s);

/** A MailQuery in Gmail's search words. */
export function gmailQuery(q: MailQuery): string {
  const parts: string[] = [];
  const f = (q.folder ?? "inbox").trim().toLowerCase();
  if (f in FOLDER_Q) {
    if (FOLDER_Q[f]) parts.push(FOLDER_Q[f]);
  } else parts.push(`label:${quoteQ(q.folder!.trim())}`);
  if (q.from) parts.push(`from:${quoteQ(q.from.trim())}`);
  if (q.to) parts.push(`to:${quoteQ(q.to.trim())}`);
  if (q.subject) parts.push(`subject:(${q.subject.trim().replace(/[()]/g, "")})`);
  if (q.unread) parts.push("is:unread");
  if (q.hasAttachment) parts.push("has:attachment");
  if (q.after) parts.push(`after:${Math.floor(q.after / 1000)}`);
  if (q.before) parts.push(`before:${Math.floor(q.before / 1000)}`);
  if (q.text?.trim()) parts.push(q.text.trim());
  return parts.join(" ");
}

interface GPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GPart[];
}
interface GMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GPart;
}

const b64 = (s: string | undefined) => (s ? Buffer.from(s, "base64url").toString("utf8") : "");

function walk(p: GPart | undefined, acc: { plain: string[]; html: string[]; files: { name: string; size: number; mime: string }[] }) {
  if (!p) return acc;
  if (p.filename && (p.body?.attachmentId || (p.body?.size ?? 0) > 0)) acc.files.push({ name: p.filename, size: p.body?.size ?? 0, mime: p.mimeType ?? "" });
  else if (p.mimeType === "text/plain" && p.body?.data) acc.plain.push(b64(p.body.data));
  else if (p.mimeType === "text/html" && p.body?.data) acc.html.push(b64(p.body.data));
  for (const c of p.parts ?? []) walk(c, acc);
  return acc;
}

/** The message's own attachments, in order. An attached email (message/rfc822) is a message of its own: its parts are
 *  left out. */
export function gmailFiles(p: GPart | undefined, out: AttachmentFile[] = []): AttachmentFile[] {
  if (!p) return out;
  if (p.filename && p.body?.attachmentId) out.push({ ref: p.body.attachmentId, name: p.filename, mime: (p.mimeType ?? "").toLowerCase(), size: p.body.size ?? 0 });
  else if (p.filename && p.body?.data) {
    const data = Buffer.from(p.body.data, "base64url");
    out.push({ ref: "", name: p.filename, mime: (p.mimeType ?? "").toLowerCase(), size: data.length, data });
  }
  if ((p.mimeType ?? "").toLowerCase() === "message/rfc822") return out;
  for (const c of p.parts ?? []) gmailFiles(c, out);
  return out;
}

export function parseGmail(m: GMessage, account: string): MailMessage {
  const h = new Map((m.payload?.headers ?? []).map((x) => [x.name.toLowerCase(), x.value]));
  const body = walk(m.payload, { plain: [], html: [], files: [] });
  const text = body.plain.length ? body.plain.join("\n").replace(/\r\n?/g, "\n").trim() : htmlToText(body.html.join("\n"));
  const labels = m.labelIds ?? [];
  const from = parseAddrs(h.get("from"))[0] ?? { email: "unknown" };
  return {
    id: m.id,
    threadId: m.threadId,
    account,
    from,
    to: parseAddrs(h.get("to")),
    cc: parseAddrs(h.get("cc")),
    replyTo: parseAddrs(h.get("reply-to")),
    subject: h.get("subject") ?? "",
    date: Number(m.internalDate) || Date.parse(h.get("date") ?? "") || 0,
    snippet: (m.snippet ?? "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&"),
    unread: labels.includes("UNREAD"),
    labels: labels.filter((l) => l !== "UNREAD" && l !== "IMPORTANT" && !l.startsWith("CATEGORY_")),
    hasAttachments: body.files.length > 0,
    text,
    ...(h.get("message-id") ? { messageId: h.get("message-id")! } : {}),
    ...(h.get("references") ? { references: h.get("references")! } : {}),
    bulk: h.has("list-unsubscribe") || h.has("list-id") || /bulk|list/i.test(h.get("precedence") ?? ""),
    attachments: body.files,
  };
}

export class GmailProvider implements MailProvider, CalProvider {
  readonly kind = "google" as const;
  private labelIds: Map<string, string> | null = null;

  constructor(
    private d: ApiDeps,
    readonly account: string,
    private me: string,
    private zone: () => string = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  ) {}

  private get = (path: string) => api(this.d, "GET", `${GMAIL}${path}`);
  private post = (path: string, body: unknown) => api(this.d, "POST", `${GMAIL}${path}`, { body });

  async search(q: MailQuery): Promise<{ items: MailSummary[]; next?: string }> {
    const p = new URLSearchParams({ q: gmailQuery(q), maxResults: String(Math.min(50, Math.max(1, q.limit ?? 15))) });
    if (q.pageToken) p.set("pageToken", q.pageToken);
    if ((q.folder ?? "inbox") === "all" || q.folder === "trash" || q.folder === "spam") p.set("includeSpamTrash", "true");
    const r = (await this.get(`/messages?${p}`)) ?? {};
    const ids: string[] = (r.messages ?? []).map((m: { id: string }) => m.id);
    const items = await mapLimit(ids, 5, async (id) => {
      const m = (await this.get(`/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=List-Unsubscribe`)) as GMessage;
      const { text: _t, cc: _c, replyTo: _r, attachments: _a, bulk: _b, messageId: _m, references: _f, ...s } = parseGmail(m, this.account);
      return s;
    });
    return { items, ...(r.nextPageToken ? { next: String(r.nextPageToken) } : {}) };
  }

  async message(id: string): Promise<MailMessage> {
    return parseGmail(await this.get(`/messages/${encodeURIComponent(id)}?format=full`), this.account);
  }

  async files(id: string): Promise<AttachmentFile[]> {
    const m = (await this.get(`/messages/${encodeURIComponent(id)}?format=full`)) as GMessage;
    return gmailFiles(m?.payload);
  }

  async fileBytes(id: string, file: AttachmentFile, max: number): Promise<Buffer> {
    if (file.data) return file.data;
    if (!file.ref) throw new MailError("That attachment couldn't be fetched.");
    const r = await this.get(`/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(file.ref)}`);
    if (typeof r?.data !== "string") throw new MailError("Gmail sent the attachment back empty.");
    if (r.data.length > Math.ceil((max * 4) / 3) + 4) throw new MailError(`"${file.name}" is too big.`);
    const data = Buffer.from(r.data, "base64url");
    if (data.length > max) throw new MailError(`"${file.name}" is too big.`);
    return data;
  }

  async thread(threadId: string): Promise<MailMessage[]> {
    const t = await this.get(`/threads/${encodeURIComponent(threadId)}?format=full`);
    return ((t?.messages ?? []) as GMessage[]).map((m) => parseGmail(m, this.account)).sort((a, b) => a.date - b.date);
  }

  async createDraft(spec: DraftSpec): Promise<Draft> {
    const p = draftParts(spec, this.me, this.zone());
    if (!p.to.length && !p.cc.length && !p.bcc.length) throw new MailError("Who should it go to?");
    const raw = Buffer.from(buildMime({ to: p.to, cc: p.cc, bcc: p.bcc, subject: p.subject, text: p.text, ...(spec.kind !== "new" && spec.kind !== "forward" && spec.base?.messageId ? { inReplyTo: spec.base.messageId, references: spec.base.references } : {}) }), "utf8").toString("base64url");
    const threadId = spec.kind === "reply" || spec.kind === "replyAll" ? spec.base?.threadId : undefined;
    const r = await this.post("/drafts", { message: { raw, ...(threadId ? { threadId } : {}) } });
    return { id: String(r.id), account: this.account, to: p.to, cc: p.cc, bcc: p.bcc, subject: p.subject, body: spec.body.trim(), ...(threadId ? { threadId } : {}) };
  }

  async getDraft(id: string): Promise<Draft> {
    const r = await this.get(`/drafts/${encodeURIComponent(id)}?format=full`);
    const m = parseGmail(r.message as GMessage, this.account);
    const h = new Map(((r.message as GMessage).payload?.headers ?? []).map((x) => [x.name.toLowerCase(), x.value]));
    return { id, account: this.account, to: m.to, cc: m.cc, bcc: parseAddrs(h.get("bcc")), subject: m.subject, body: draftNewText(m.text), threadId: m.threadId };
  }

  async sendDraft(id: string): Promise<void> {
    await this.post("/drafts/send", { id });
  }

  async deleteDraft(id: string): Promise<void> {
    await api(this.d, "DELETE", `${GMAIL}/drafts/${encodeURIComponent(id)}`);
  }

  private modify(ids: string[], add: string[], remove: string[]): Promise<unknown> {
    return this.post("/messages/batchModify", { ids, ...(add.length ? { addLabelIds: add } : {}), ...(remove.length ? { removeLabelIds: remove } : {}) });
  }

  async archive(ids: string[]): Promise<void> {
    await this.modify(ids, [], ["INBOX"]);
  }

  async trash(ids: string[]): Promise<void> {
    await mapLimit(ids, 4, (id) => this.post(`/messages/${encodeURIComponent(id)}/trash`, {}));
  }

  async markRead(ids: string[], read: boolean): Promise<void> {
    await this.modify(ids, read ? [] : ["UNREAD"], read ? ["UNREAD"] : []);
  }

  /** A label's id, creating the label when `create` and it's missing. */
  private async labelId(name: string, create: boolean): Promise<string> {
    const sys = name.trim().toUpperCase();
    if (["INBOX", "STARRED", "IMPORTANT", "SPAM", "TRASH", "UNREAD"].includes(sys)) return sys;
    if (!this.labelIds) {
      const r = await this.get("/labels");
      this.labelIds = new Map(((r?.labels ?? []) as { id: string; name: string }[]).map((l) => [l.name.toLowerCase(), l.id]));
    }
    const hit = this.labelIds.get(name.trim().toLowerCase());
    if (hit) return hit;
    if (!create) throw new MailError(`There's no label called "${name}".`);
    const r = await this.post("/labels", { name: name.trim(), labelListVisibility: "labelShow", messageListVisibility: "show" });
    this.labelIds.set(name.trim().toLowerCase(), String(r.id));
    return String(r.id);
  }

  async move(ids: string[], folder: string): Promise<void> {
    const id = await this.labelId(folder, true);
    await this.modify(ids, [id], id === "INBOX" ? [] : ["INBOX"]);
  }

  async label(ids: string[], label: string, add: boolean): Promise<void> {
    const id = await this.labelId(label, add);
    await this.modify(ids, add ? [id] : [], add ? [] : [id]);
  }

  async changes(cursor: string | undefined): Promise<MailChanges> {
    const baseline = async (): Promise<MailChanges> => ({ cursor: String((await this.get("/profile")).historyId), added: [] });
    if (!cursor) return baseline();
    const added: string[] = [];
    let page: string | undefined;
    // A large delta can span more than one poll. Keep the original history ID with the
    // continuation token until the final page, whose history ID becomes the new baseline.
    let start = cursor;
    if (cursor.startsWith("{")) {
      const saved = JSON.parse(cursor) as { start: string; page: string };
      start = saved.start;
      page = saved.page;
    }
    let latest = start;
    for (let i = 0; i < 10; i++) {
      const p = new URLSearchParams({ startHistoryId: start, historyTypes: "messageAdded", labelId: "INBOX", maxResults: "100" });
      if (page) p.set("pageToken", page);
      let r: any;
      try {
        r = await this.get(`/history?${p}`);
      } catch (e) {
        // The history id is too old (Gmail keeps about a week): start again from now.
        if (e instanceof MailError && e.status === 404) return baseline();
        throw e;
      }
      for (const h of r?.history ?? [])
        for (const a of h.messagesAdded ?? []) {
          const labels: string[] = a.message?.labelIds ?? [];
          if (a.message?.id && labels.includes("INBOX") && !labels.includes("DRAFT") && !labels.includes("SENT") && !added.includes(a.message.id)) added.push(a.message.id);
        }
      if (r?.historyId) latest = String(r.historyId);
      page = r?.nextPageToken;
      if (!page) break;
    }
    return { cursor: page ? JSON.stringify({ start, page }) : latest, added };
  }

  // ───────────── Google Calendar ─────────────

  private cal = (method: string, path: string, body?: unknown) => api(this.d, method, `${GCAL}${path}`, body === undefined ? {} : { body });
  private calList: { at: number; list: { id: string; name: string; primary: boolean; canWrite: boolean; reminders?: number[] }[] } | null = null;

  async calendars(): Promise<{ id: string; name: string; primary: boolean; canWrite: boolean; reminders?: number[] }[]> {
    if (this.calList && Date.now() - this.calList.at < 3600_000) return this.calList.list;
    const r = await this.cal("GET", "/users/me/calendarList?maxResults=50");
    const list = ((r?.items ?? []) as { id: string; summary?: string; summaryOverride?: string; primary?: boolean; accessRole?: string; selected?: boolean; defaultReminders?: { method?: string; minutes?: number }[] }[])
      .filter((c) => c.primary || (c.accessRole === "owner" && c.selected !== false))
      .slice(0, 6)
      .map((c) => ({ id: c.id, name: c.summaryOverride || c.summary || c.id, primary: !!c.primary, canWrite: c.accessRole === "owner" || c.accessRole === "writer", ...(Array.isArray(c.defaultReminders) ? { reminders: reminderMinutes(c.defaultReminders) } : {}) }));
    this.calList = { at: Date.now(), list };
    return list;
  }

  async events(from: number, to: number): Promise<AcctEvent[]> {
    const out: AcctEvent[] = [];
    for (const c of await this.calendars()) {
      let page: string | undefined;
      for (let i = 0; i < 8; i++) {
        const p = new URLSearchParams({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: "true", showDeleted: "true", maxResults: "250", orderBy: "startTime" });
        if (page) p.set("pageToken", page);
        const r = await this.cal("GET", `/calendars/${encodeURIComponent(c.id)}/events?${p}`);
        for (const e of r?.items ?? []) {
          const ev = this.toEvent(e, c.id, c.name, c.reminders);
          if (ev) out.push(ev);
        }
        page = r?.nextPageToken;
        if (!page) break;
      }
    }
    return out.sort((a, b) => a.start - b.start);
  }

  private when(t: { dateTime?: string; date?: string } | undefined): { ms: number; allDay: boolean } | null {
    if (t?.dateTime) return { ms: Date.parse(t.dateTime), allDay: false };
    if (t?.date) {
      const [y, m, d] = t.date.split("-").map(Number);
      return { ms: toEpoch({ y, m, d }, this.zone()), allDay: true };
    }
    return null;
  }

  private toEvent(e: any, calendarId: string, calendarName: string, calendarReminders?: number[]): AcctEvent | null {
    const s = this.when(e.start);
    const en = this.when(e.end);
    if (!s) {
      // A cancelled single occurrence comes back with only its id and status.
      if (e.status !== "cancelled") return null;
    }
    const self = ((e.attendees ?? []) as { self?: boolean; responseStatus?: string }[]).find((a) => a.self);
    const loc: string | undefined = e.location || undefined;
    // The event's own reminders: its overrides, or the calendar's defaults when it uses them.
    const rem = e.reminders?.useDefault ? calendarReminders : Array.isArray(e.reminders?.overrides) ? reminderMinutes(e.reminders.overrides) : e.reminders && !e.reminders.useDefault ? [] : undefined;
    return {
      ...(rem ? { reminders: rem } : {}),
      id: String(e.id),
      calendarId,
      calendarName,
      title: e.summary || "(no title)",
      start: s?.ms ?? 0,
      end: en?.ms ?? s?.ms ?? 0,
      allDay: !!s?.allDay,
      ...(loc ? { location: loc } : {}),
      ...(e.description ? { notes: htmlToText(String(e.description)).slice(0, 500) } : {}),
      ...(e.organizer?.email ? { organizer: { email: e.organizer.email, ...(e.organizer.displayName ? { name: e.organizer.displayName } : {}) } } : {}),
      isOrganizer: !!e.organizer?.self || !e.organizer,
      attendees: (e.attendees ?? []).length,
      ...(self?.responseStatus ? { myResponse: self.responseStatus as AcctEvent["myResponse"] } : {}),
      cancelled: e.status === "cancelled",
      updated: Date.parse(e.updated ?? "") || 0,
      online: !!e.hangoutLink || !!e.conferenceData || /zoom\.us|teams\.microsoft|meet\.google/i.test(loc ?? ""),
    };
  }

  private body(ev: EventInput): Record<string, unknown> {
    const b: Record<string, unknown> = {};
    if (ev.title !== undefined) b.summary = ev.title;
    if (ev.location !== undefined) b.location = ev.location ?? "";
    if (ev.notes !== undefined) b.description = ev.notes ?? "";
    if (ev.start !== undefined && ev.end !== undefined) {
      if (ev.allDay) {
        b.start = { date: fmtYmd(wallOf(ev.start, ev.zone)) };
        b.end = { date: fmtYmd(wallOf(ev.end, ev.zone)) };
      } else {
        b.start = { dateTime: new Date(ev.start).toISOString(), timeZone: ev.zone };
        b.end = { dateTime: new Date(ev.end).toISOString(), timeZone: ev.zone };
      }
    }
    return b;
  }

  private async calName(id: string): Promise<string> {
    return (await this.calendars()).find((c) => c.id === id)?.name ?? id;
  }

  async create(calendarId: string | undefined, ev: EventInput): Promise<AcctEvent> {
    const id = calendarId ?? "primary";
    const r = await this.cal("POST", `/calendars/${encodeURIComponent(id)}/events?sendUpdates=all`, this.body(ev));
    return this.toEvent(r, id, await this.calName(id))!;
  }

  async update(calendarId: string, id: string, ev: EventInput): Promise<AcctEvent> {
    const r = await this.cal("PATCH", `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}?sendUpdates=all`, this.body(ev));
    return this.toEvent(r, calendarId, await this.calName(calendarId))!;
  }

  async cancel(calendarId: string, id: string, note?: string): Promise<void> {
    const e = await this.cal("GET", `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}`);
    if (e?.organizer && !e.organizer.self) return this.respond(calendarId, id, "decline", note);
    await this.cal("DELETE", `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}?sendUpdates=all`);
  }

  async respond(calendarId: string, id: string, answer: Response3, note?: string): Promise<void> {
    const e = await this.cal("GET", `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}`);
    const attendees = (e?.attendees ?? []) as { self?: boolean; email?: string; responseStatus?: string; comment?: string }[];
    const self = attendees.find((a) => a.self || a.email?.toLowerCase() === this.me.toLowerCase());
    if (!self) throw new MailError("You aren't on that event's guest list, so there's nothing to answer.");
    self.responseStatus = answer === "accept" ? "accepted" : answer === "decline" ? "declined" : "tentative";
    if (note) self.comment = note;
    await this.cal("PATCH", `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}?sendUpdates=all`, { attendees });
  }
}

/** Google's reminders ({ method: "popup" | "email", minutes }) → minutes before, popups only (an email reminder isn't Argus's to say). */
function reminderMinutes(list: { method?: string; minutes?: number }[]): number[] {
  return [...new Set(list.filter((r) => r && r.method !== "email" && Number.isFinite(r.minutes) && r.minutes! >= 0).map((r) => Math.round(r.minutes!)))].sort((a, b) => b - a).slice(0, 5);
}
