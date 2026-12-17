/**
 * One interface over Gmail and Microsoft Graph (Outlook.com, Hotmail, Live, work and school accounts): mail and
 * calendars. gmail.ts and graph.ts implement it; everything else (tools, polling, triage, notices) only sees this.
 */

export type MailProviderKind = "google" | "microsoft";

export interface Addr {
  name?: string;
  email: string;
}

/** A search over one mailbox. Every field is optional; an empty query lists the inbox, newest first. */
export interface MailQuery {
  /** Free text (anywhere in the message). */
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  unread?: boolean;
  /** Epoch ms. */
  after?: number;
  before?: number;
  /** inbox (default), sent, drafts, trash, spam, archive, all, or a label / folder name. */
  folder?: string;
  hasAttachment?: boolean;
  limit?: number;
  /** From a previous page's `next`. */
  pageToken?: string;
}

export interface MailSummary {
  id: string;
  threadId: string;
  /** The account's id (accounts.ts). */
  account: string;
  from: Addr;
  to: Addr[];
  subject: string;
  /** Epoch ms. */
  date: number;
  snippet: string;
  unread: boolean;
  /** Gmail labels / Outlook categories (and the folder for Outlook). */
  labels: string[];
  hasAttachments: boolean;
}

export interface MailMessage extends MailSummary {
  cc: Addr[];
  replyTo: Addr[];
  /** Plain text of the body (from text/plain, or the HTML turned into text). */
  text: string;
  /** The RFC 5322 Message-ID (replies thread on it). */
  messageId?: string;
  references?: string;
  /** Sent by a mailing list or newsletter (List-Unsubscribe / List-Id). */
  bulk: boolean;
  attachments: { name: string; size: number; mime: string }[];
}

export type DraftKind = "new" | "reply" | "replyAll" | "forward";

export interface DraftSpec {
  kind: DraftKind;
  to?: Addr[];
  cc?: Addr[];
  bcc?: Addr[];
  subject?: string;
  /** The new text (above the quoted original for replies and forwards). */
  body: string;
  /** reply / replyAll / forward: the message answered. */
  base?: MailMessage;
}

export interface Draft {
  id: string;
  account: string;
  to: Addr[];
  cc: Addr[];
  bcc: Addr[];
  subject: string;
  /** What will be sent (the new text; a quoted original under it is summarised as "(original quoted below)"). */
  body: string;
  threadId?: string;
}

export interface MailChanges {
  /** Pass back next time. */
  cursor: string;
  /** Ids of messages that arrived in the inbox since the last cursor (none on the first call: that sets the baseline). */
  added: string[];
}

/** A file attached to a message, as the provider lists it (before its bytes are fetched). */
export interface AttachmentFile {
  /** Gmail's attachmentId / Graph's attachment id. */
  ref: string;
  name: string;
  mime: string;
  /** Bytes, as the provider states it (Graph's includes a little overhead). */
  size: number;
  /** Gmail sends small parts inline; their bytes are here already. */
  data?: Buffer;
}

export interface MailProvider {
  readonly kind: MailProviderKind;
  search(q: MailQuery): Promise<{ items: MailSummary[]; next?: string }>;
  message(id: string): Promise<MailMessage>;
  /** Every message in the thread, oldest first. */
  thread(threadId: string): Promise<MailMessage[]>;
  createDraft(spec: DraftSpec): Promise<Draft>;
  getDraft(id: string): Promise<Draft>;
  sendDraft(id: string): Promise<void>;
  deleteDraft(id: string): Promise<void>;
  archive(ids: string[]): Promise<void>;
  trash(ids: string[]): Promise<void>;
  markRead(ids: string[], read: boolean): Promise<void>;
  /** A folder (Outlook) or label that replaces the inbox (Gmail). Creates it when missing. */
  move(ids: string[], folder: string): Promise<void>;
  /** Add or remove a Gmail label / Outlook category. */
  label(ids: string[], label: string, add: boolean): Promise<void>;
  changes(cursor: string | undefined): Promise<MailChanges>;
  /** Files attached to this message itself: not ones inside an attached email, not Outlook's cloud links or attached
   *  items. */
  files?(id: string): Promise<AttachmentFile[]>;
  /** One listed file's bytes; throws MailError when there are more than `max`. */
  fileBytes?(id: string, file: AttachmentFile, max: number): Promise<Buffer>;
}

export type Response3 = "accept" | "decline" | "tentative";

export interface AcctEvent {
  /** Provider event id. */
  id: string;
  calendarId: string;
  calendarName: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  location?: string;
  notes?: string;
  organizer?: Addr;
  /** The account owner organises it (so moving or cancelling it tells the guests). */
  isOrganizer: boolean;
  attendees: number;
  /** The owner's answer to an invite. */
  myResponse?: "accepted" | "declined" | "tentative" | "needsAction";
  cancelled: boolean;
  /** Last change, epoch ms. */
  updated: number;
  /** A video call link or "online meeting". */
  online: boolean;
  /** ADDITIVE (calendar alerts): the event's own reminders, minutes before the start ([] = turned off there;
   *  absent = the provider didn't say). */
  reminders?: number[];
}

export interface EventInput {
  title?: string;
  start?: number;
  end?: number;
  allDay?: boolean;
  location?: string | null;
  notes?: string | null;
  /** IANA zone for all-day dates (and Outlook's display zone). */
  zone: string;
}

export interface CalProvider {
  calendars(): Promise<{ id: string; name: string; primary: boolean; canWrite: boolean }[]>;
  /** Events overlapping [from, to) on the account's calendars (primary and the ones it owns), with cancelled ones. */
  events(from: number, to: number): Promise<AcctEvent[]>;
  create(calendarId: string | undefined, ev: EventInput): Promise<AcctEvent>;
  update(calendarId: string, id: string, ev: EventInput): Promise<AcctEvent>;
  /** Organizer: cancel (guests are told); otherwise remove it from the calendar. */
  cancel(calendarId: string, id: string, note?: string): Promise<void>;
  respond(calendarId: string, id: string, answer: Response3, note?: string): Promise<void>;
}

export class MailError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "MailError";
  }
}
