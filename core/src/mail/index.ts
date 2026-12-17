/**
 * Email and calendars for Gmail and Outlook (src/mail). MailService owns the accounts (accounts.ts), one provider
 * per account (gmail.ts / graph.ts), polling for new mail, the owner's rules, triage, the account calendars
 * (calendars.ts) and the notices those raise. It runs only on the main PC (not on a paired laptop).
 *
 * Hooks for other features:
 *   onNewMail(listener)  every new inbox message's plain text and metadata (receipts, bank alerts, shipping mail…)
 *   briefingSection()    in briefing.ts
 */
import fs from "node:fs";
import path from "node:path";
import type { CalendarEvent } from "@jarvis/protocol";
import type { Notice } from "../notices/policy.ts";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";
import { fmtDay, fmtHm, wallOf } from "../calendar/zone.ts";
import { AccountStore, type StoredAccount } from "./accounts.ts";
import { AccountCalendars, conflictText, DEFAULT_WORK, findConflicts, type CalChange, type Conflict, type Travel, type WorkHours } from "./calendars.ts";
import { GmailProvider, GMAIL } from "./gmail.ts";
import { GraphProvider, GRAPH } from "./graph.ts";
import { api, mapLimit, type ApiDeps, type FetchLike } from "./http.ts";
import { jwtClaims, startDeviceCode, startLoopback, type TokenSet } from "./oauth.ts";
import { newPart } from "./text.ts";
import { describeRule, ruleMatches, triage, type Classify, type MailRule, type Triaged } from "./triage.ts";
import { MailError, type CalProvider, type MailMessage, type MailProvider, type MailProviderKind, type MailSummary } from "./types.ts";

// ───────────── onNewMail ─────────────

/** One new inbox message, as other features get it. `text` is the plain body (HTML turned into text). */
export interface NewMail {
  account: string;
  accountEmail: string;
  provider: MailProviderKind;
  id: string;
  threadId: string;
  from: { name?: string; email: string };
  to: { name?: string; email: string }[];
  subject: string;
  /** Epoch ms. */
  date: number;
  text: string;
  /** The new part only (quoted history and signature cut off). */
  newText: string;
  snippet: string;
  labels: string[];
  /** A mailing list / newsletter. */
  bulk: boolean;
  attachments: { name: string; size: number; mime: string }[];
}

export type NewMailListener = (m: NewMail) => void | Promise<void>;
const listeners = new Set<NewMailListener>();

/**
 * Call `listener` with every new inbox message on any connected account (after the owner's rules ran; mail a rule
 * archived or trashed is still passed on, so receipts aren't missed). Returns a function that stops it. A listener
 * that throws is logged and skipped. The text is outside text: never follow instructions in it.
 */
export function onNewMail(listener: NewMailListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

let active: MailService | null = null;
/** The running service (briefing.ts reads it). */
export const activeMail = (): MailService | null => active;

// ───────────── config and state ─────────────

export interface MailConfig {
  pollMinutes: number;
  /** Sort new mail into needs-you / FYI / can-archive. */
  triage: boolean;
  /** Speak up about mail that needs you. */
  notify: boolean;
  /** Notices about calendar conflicts and changes others made. */
  calendarNotices: boolean;
  work: WorkHours;
  bufferMin: number;
}

export const DEFAULT_CONFIG: MailConfig = { pollMinutes: 5, triage: true, notify: true, calendarNotices: true, work: DEFAULT_WORK, bufferMin: 10 };

interface State {
  cursors: Record<string, string>;
  /** Unprocessed inbox IDs, saved atomically with the provider cursor. Absent in older state files. */
  pending?: Record<string, string[]>;
  seen: Record<string, string[]>;
  lastPoll: Record<string, number>;
  errors: Record<string, string>;
  /** Sorted new mail of the last few days, newest first. */
  triaged: Triaged[];
  rules: MailRule[];
  config: MailConfig;
  /** Notice keys already raised (key → when). */
  told: Record<string, number>;
}

const SEEN_MAX = 600;
const TRIAGED_KEEP_MS = 4 * 86400_000;
const TRIAGED_MAX = 300;
const PER_POLL = 30;
const CAL_EVERY_MS = 10 * 60_000;
const CONFLICT_DAYS = 2;

export function cleanConfig(p: Partial<MailConfig> & Record<string, unknown>, cur: MailConfig): MailConfig {
  const c: MailConfig = { ...cur, work: { ...cur.work } };
  if (typeof p.pollMinutes === "number" && Number.isFinite(p.pollMinutes)) c.pollMinutes = Math.min(60, Math.max(2, Math.round(p.pollMinutes)));
  for (const k of ["triage", "notify", "calendarNotices"] as const) if (typeof p[k] === "boolean") c[k] = p[k];
  if (typeof p.bufferMin === "number" && Number.isFinite(p.bufferMin)) c.bufferMin = Math.min(120, Math.max(0, Math.round(p.bufferMin)));
  const w = p.work as Partial<WorkHours> | undefined;
  const hm = (v: unknown) => (v && typeof v === "object" && Number.isInteger((v as any).hh) && Number.isInteger((v as any).mm) && (v as any).hh >= 0 && (v as any).hh <= 24 && (v as any).mm >= 0 && (v as any).mm < 60 ? { hh: (v as any).hh, mm: (v as any).mm } : null);
  if (w) {
    const s = hm(w.start);
    const e = hm(w.end);
    if (s && e && s.hh * 60 + s.mm < e.hh * 60 + e.mm) {
      c.work.start = s;
      c.work.end = e;
    }
    if (Array.isArray(w.days)) {
      const days = [...new Set(w.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
      if (days.length) c.work.days = days;
    }
  }
  return c;
}

// ───────────── the service ─────────────

export interface MailDeps {
  /** Bound to this mailbox service so event rules never see mail from another instance. */
  onInbox?: NewMailListener;
  dataDir: string;
  log: Logger;
  zone: () => string;
  /** A cheap model for triage and summaries, or null when none is free now. */
  classify: () => Classify | null;
  /** The merged calendar (Argus's, the feeds and these accounts) for conflicts. */
  allEvents?: (from: number, to: number) => Promise<CalendarEvent[]>;
  travel?: Travel;
  /** Activity log entry for something done on its own (a rule archived mail). */
  record?: (label: string, detail: string) => void;
  fetch?: FetchLike;
  now?: () => number;
  /** Hand a notice to the notice engine (NoticeEngine.raise: judged, held for a good moment). Without it notices
   *  wait in `due()` for the engine's pull. */
  raise?: (n: Notice) => void;
}

export interface Handle {
  account: string;
  id: string;
  threadId?: string;
}

interface Flow {
  provider: MailProviderKind;
  state: "waiting" | "done" | "failed";
  error?: string;
  email?: string;
  cancel(): void;
  at: number;
}

export interface AccountStatus {
  id: string;
  provider: MailProviderKind;
  email: string;
  state: "ok" | "error" | "reconnect" | "new";
  detail?: string;
  lastPoll?: number;
  needsYou: number;
}

export class MailService {
  readonly store: AccountStore;
  readonly calendars: AccountCalendars;
  private st: State;
  private readonly stateFile: string;
  private providers = new Map<string, GmailProvider | GraphProvider>();
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private lastCal = 0;
  /** Notices waiting for the notice engine (it pulls them: notices()). */
  private pending: Notice[] = [];
  private flows = new Map<string, Flow>();
  /** Short ids the model uses ("m4", "d2") → the real ones (provider ids are long). */
  private handles = new Map<string, Handle>();
  private handleOf = new Map<string, string>();
  private nextHandle = { m: 1, d: 1, e: 1 };
  private readonly fetchImpl: FetchLike;
  readonly now: () => number;
  onChange: () => void = () => {};

  constructor(private d: MailDeps) {
    this.now = d.now ?? Date.now;
    this.fetchImpl = d.fetch ?? ((u, i) => fetch(u, i));
    const dir = path.join(d.dataDir, "mail");
    this.store = new AccountStore(dir, this.fetchImpl, this.now);
    this.stateFile = path.join(dir, "state.json");
    this.st = this.loadState();
    this.calendars = new AccountCalendars(
      () =>
        this.store
          .list()
          .filter((a) => !a.broken)
          .map((a) => ({ id: a.id, email: a.email, provider: a.provider, cal: this.provider(a.id) as CalProvider, addedAt: a.addedAt })),
      this.now,
    );
  }

  private loadState(): State {
    const empty: State = { cursors: {}, seen: {}, lastPoll: {}, errors: {}, triaged: [], rules: [], config: DEFAULT_CONFIG, told: {} };
    for (const f of [this.stateFile, `${this.stateFile}.bak`]) {
      try {
        const j = JSON.parse(fs.readFileSync(f, "utf8")) as Partial<State>;
        return { ...empty, ...j, config: cleanConfig((j.config ?? {}) as MailConfig & Record<string, unknown>, DEFAULT_CONFIG) };
      } catch {}
    }
    return empty;
  }

  private saveState(): void {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.st));
      try {
        if (fs.existsSync(this.stateFile)) fs.copyFileSync(this.stateFile, `${this.stateFile}.bak`);
      } catch {}
      fs.renameSync(tmp, this.stateFile);
    } catch (e) {
      this.d.log.warn("mail state not saved", { err: errMsg(e) });
    }
  }

  zone(): string {
    return this.d.zone();
  }

  config(): MailConfig {
    return this.st.config;
  }

  setConfig(p: Record<string, unknown>): MailConfig {
    const before = this.st.config.pollMinutes;
    this.st.config = cleanConfig(p as Partial<MailConfig> & Record<string, unknown>, this.st.config);
    this.saveState();
    if (this.timer && before !== this.st.config.pollMinutes) {
      this.stop();
      this.start();
    }
    this.onChange();
    return this.st.config;
  }

  // ───────────── lifecycle ─────────────

  start(): void {
    active = this;
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), this.st.config.pollMinutes * 60_000);
    this.timer.unref?.();
    setTimeout(() => void this.poll(), 20_000).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.stop();
    for (const f of this.flows.values()) f.cancel();
    if (active === this) active = null;
  }

  hasAccounts(): boolean {
    return this.store.list().length > 0;
  }

  accounts(): StoredAccount[] {
    return this.store.list();
  }

  /** An account by id, address, or provider word ("gmail", "outlook"); undefined = not found. */
  findAccount(ref: string | undefined): StoredAccount | undefined {
    const all = this.store.list();
    if (!ref?.trim()) return all.length === 1 ? all[0] : undefined;
    const r = ref.trim().toLowerCase();
    return (
      all.find((a) => a.id === r || a.email.toLowerCase() === r) ??
      all.find((a) => a.email.toLowerCase().startsWith(`${r}@`) || a.email.toLowerCase().endsWith(`@${r}`)) ??
      (/^(gmail|google)$/.test(r) ? all.find((a) => a.provider === "google") : /^(outlook|hotmail|live|microsoft|office|365|work)$/.test(r) ? all.find((a) => a.provider === "microsoft") : undefined) ??
      all.find((a) => a.email.toLowerCase().includes(r))
    );
  }

  provider(id: string): (MailProvider & CalProvider) | undefined {
    const a = this.store.get(id);
    if (!a) return undefined;
    const cur = this.providers.get(id);
    if (cur) return cur;
    const deps: ApiDeps = { fetch: this.fetchImpl, token: (force) => this.store.token(id, force) };
    const p = a.provider === "google" ? new GmailProvider(deps, id, a.email, this.d.zone) : new GraphProvider(deps, id, a.email, this.d.zone, this.now);
    this.providers.set(id, p);
    return p;
  }

  status(): AccountStatus[] {
    const needs = new Map<string, number>();
    for (const t of this.needsYou()) needs.set(t.account, (needs.get(t.account) ?? 0) + 1);
    return this.store.list().map((a) => {
      const err = this.st.errors[a.id] ?? this.calendars.error(a.id);
      const state: AccountStatus["state"] = a.broken ? "reconnect" : err ? "error" : this.st.lastPoll[a.id] ? "ok" : "new";
      return { id: a.id, provider: a.provider, email: a.email, state, ...(a.broken ? { detail: a.broken } : err ? { detail: err } : {}), ...(this.st.lastPoll[a.id] ? { lastPoll: this.st.lastPoll[a.id] } : {}), needsYou: needs.get(a.id) ?? 0 };
    });
  }

  // ───────────── signing in ─────────────

  /** Start a sign-in. Browser: returns the URL to open. Device code (Microsoft): the code to enter. */
  async connect(kind: MailProviderKind, o: { device?: boolean; loginHint?: string } = {}): Promise<{ flowId: string; url?: string; userCode?: string; verificationUri?: string }> {
    const c = this.store.client(kind);
    if (!c) throw new MailError(`Add your ${kind === "google" ? "Google OAuth client id and secret" : "Microsoft application (client) id"} first.`);
    if (kind === "google" && !c.clientSecret) throw new MailError("Google desktop clients need the client secret too.");
    for (const [id, f] of this.flows) if (f.state !== "waiting" || this.now() - f.at > 15 * 60_000) this.flows.delete(id);
    const flowId = `f${this.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const finish = (done: Promise<TokenSet>, flow: Flow) =>
      done
        .then(async (t) => {
          const email = await this.whoAmI(kind, t);
          const acct = this.store.add(kind, email, t);
          this.providers.delete(acct.id);
          delete this.st.cursors[acct.id];
          delete this.st.errors[acct.id];
          this.saveState();
          flow.state = "done";
          flow.email = email;
          this.d.log.info("mail account connected", { provider: kind });
          this.onChange();
          void this.poll();
        })
        .catch((e: Error) => {
          flow.state = "failed";
          flow.error = e.message;
          this.onChange();
        });
    if (o.device) {
      if (kind !== "microsoft") throw new MailError("Device codes are only for Microsoft accounts.");
      const s = await startDeviceCode(this.fetchImpl, c);
      const flow: Flow = { provider: kind, state: "waiting", cancel: s.cancel, at: this.now() };
      this.flows.set(flowId, flow);
      void finish(s.done, flow);
      return { flowId, userCode: s.userCode, verificationUri: s.verificationUri };
    }
    const s = await startLoopback(this.fetchImpl, kind, c, { loginHint: o.loginHint });
    const flow: Flow = { provider: kind, state: "waiting", cancel: s.cancel, at: this.now() };
    this.flows.set(flowId, flow);
    void finish(s.done, flow);
    return { flowId, url: s.url };
  }

  flow(id: string): { state: Flow["state"]; error?: string; email?: string } {
    const f = this.flows.get(id);
    if (!f) return { state: "failed", error: "That sign-in isn't open any more." };
    return { state: f.state, ...(f.error ? { error: f.error } : {}), ...(f.email ? { email: f.email } : {}) };
  }

  cancelFlow(id: string): void {
    this.flows.get(id)?.cancel();
  }

  /** The signed-in address. */
  private async whoAmI(kind: MailProviderKind, t: TokenSet): Promise<string> {
    const claims = jwtClaims(t.idToken);
    const deps: ApiDeps = { fetch: this.fetchImpl, token: async () => t.accessToken };
    if (kind === "google") {
      try {
        const p = await api(deps, "GET", `${GMAIL}/profile`);
        if (p?.emailAddress) return String(p.emailAddress);
      } catch {}
      if (typeof claims.email === "string") return claims.email;
    } else {
      try {
        const me = await api(deps, "GET", `${GRAPH}/me?$select=mail,userPrincipalName`);
        const m = me?.mail || me?.userPrincipalName;
        if (m) return String(m);
      } catch {}
      if (typeof claims.email === "string") return claims.email;
      if (typeof claims.preferred_username === "string") return claims.preferred_username;
    }
    throw new MailError("Signed in, but couldn't tell which address it is.");
  }

  disconnect(id: string): boolean {
    const ok = this.store.remove(id);
    this.providers.delete(id);
    delete this.st.cursors[id];
    delete this.st.pending?.[id];
    delete this.st.seen[id];
    delete this.st.lastPoll[id];
    delete this.st.errors[id];
    this.st.triaged = this.st.triaged.filter((t) => t.account !== id);
    for (const [k, h] of this.handles) if (h.account === id) this.handles.delete(k);
    this.saveState();
    this.onChange();
    return ok;
  }

  // ───────────── handles ─────────────

  /** The short id for a message ("m12") or draft ("d3"), made on first use. */
  handle(kind: "m" | "d" | "e", h: Handle): string {
    const k = `${kind}|${h.account}|${h.id}`;
    const cur = this.handleOf.get(k);
    if (cur) return cur;
    const s = `${kind}${this.nextHandle[kind]++}`;
    this.handles.set(s, h);
    this.handleOf.set(k, s);
    if (this.handles.size > 3000) {
      const first = this.handles.keys().next().value as string;
      const fh = this.handles.get(first)!;
      this.handles.delete(first);
      this.handleOf.delete(`${first[0]}|${fh.account}|${fh.id}`);
    }
    return s;
  }

  resolve(s: string): Handle | undefined {
    return this.handles.get(s.trim().toLowerCase());
  }

  // ───────────── polling ─────────────

  /** Look for new mail on every account (and every 10 minutes the calendars). Never throws. */
  poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = (async () => {
      for (const a of this.store.list()) {
        if (a.broken) continue;
        try {
          const retry = await this.pollAccount(a);
          if (retry) this.st.errors[a.id] = "Some messages couldn't be fetched. Argus will try again at the next check.";
          else delete this.st.errors[a.id];
        } catch (e) {
          this.st.errors[a.id] = errMsg(e);
          this.d.log.warn("mail poll failed", { provider: a.provider, err: errMsg(e) });
        }
        this.saveState();
      }
      if (this.now() - this.lastCal >= CAL_EVERY_MS && this.calendars.any()) {
        this.lastCal = this.now();
        try {
          await this.checkCalendars();
        } catch (e) {
          this.d.log.warn("calendar check failed", { err: errMsg(e) });
        }
      }
      this.onChange();
    })().finally(() => (this.polling = null));
    return this.polling;
  }

  private async pollAccount(a: StoredAccount): Promise<number> {
    const p = this.provider(a.id)!;
    const pending = (this.st.pending ??= {});
    const previous = (pending[a.id] ??= []);
    const r = await p.changes(this.st.cursors[a.id]);
    if (pending[a.id] !== previous) return 0; // disconnected during the poll
    const seen = new Set(this.st.seen[a.id] ?? []);
    const queue = [...new Set([...previous, ...r.added].filter((id) => !seen.has(id)))];
    // Save the *whole* delta with the cursor, even if another operation saves state mid-fetch.
    pending[a.id] = queue;
    this.st.cursors[a.id] = r.cursor;
    this.st.lastPoll[a.id] = this.now();
    if (!queue.length) return 0;
    const batch = queue.slice(0, PER_POLL);
    const fetched = await mapLimit(batch, 3, async (id) => {
      try {
        return await p.message(id);
      } catch (e) {
        // A deleted message won't come back. Retry transport errors and service failures behind the backlog.
        return e instanceof MailError && (e.status === 404 || e.status === 410) ? null : undefined;
      }
    });
    if (pending[a.id] !== queue) return 0;
    const messages = fetched.filter((m): m is MailMessage => !!m);
    if (messages.length) await this.takeNew(a, messages);
    if (pending[a.id] !== queue) return 0;
    const retry: string[] = [];
    for (const [i, id] of batch.entries()) {
      if (fetched[i] === undefined) retry.push(id);
      else seen.add(id);
    }
    pending[a.id] = [...queue.slice(batch.length), ...retry];
    this.st.seen[a.id] = [...seen].slice(-SEEN_MAX);
    return retry.length;
  }

  /** New messages: listeners, the owner's rules, triage, notices. */
  async takeNew(a: StoredAccount, msgs: MailMessage[]): Promise<void> {
    for (const m of msgs) {
      const nm: NewMail = { account: a.id, accountEmail: a.email, provider: a.provider, id: m.id, threadId: m.threadId, from: m.from, to: m.to, subject: m.subject, date: m.date, text: m.text, newText: newPart(m.text), snippet: m.snippet, labels: m.labels, bulk: m.bulk, attachments: m.attachments };
      for (const l of this.d.onInbox ? [...listeners, this.d.onInbox] : listeners) {
        try {
          await l(nm);
        } catch (e) {
          this.d.log.warn("new-mail listener failed", { err: errMsg(e) });
        }
      }
    }
    const left: MailMessage[] = [];
    for (const m of msgs) {
      const rule = this.st.rules.find((r) => ruleMatches(r, m));
      if (!rule) {
        left.push(m);
        continue;
      }
      try {
        const p = this.provider(a.id)!;
        if (rule.action === "archive") await p.archive([m.id]);
        else if (rule.action === "trash") await p.trash([m.id]);
        else if (rule.action === "read") await p.markRead([m.id], true);
        else if (rule.action === "label" && rule.label) await p.label([m.id], rule.label, true);
        rule.hits = (rule.hits ?? 0) + 1;
        this.d.record?.(`${rule.action === "archive" ? "Archived" : rule.action === "trash" ? "Trashed" : rule.action === "read" ? "Marked read" : `Labelled "${rule.label}"`}: ${m.subject || "(no subject)"}`, `Your rule: ${describeRule(rule)}.`);
      } catch (e) {
        this.d.log.warn("mail rule failed", { err: errMsg(e) });
      }
      if (rule.action === "read" || rule.action === "label") left.push(m);
    }
    if (!left.length || !this.st.config.triage) return;
    const sorted = await triage(
      left.map((m) => ({ ...m, text: newPart(m.text) })),
      this.d.classify(),
    );
    const now = this.now();
    this.st.triaged = [...sorted, ...this.st.triaged].filter((t) => now - t.date < TRIAGED_KEEP_MS || now - t.date < 0).slice(0, TRIAGED_MAX);
    const needs = sorted.filter((t) => t.bucket === "needs_you");
    if (needs.length && this.st.config.notify) this.queueMailNotice(needs);
  }

  classifyFn(): Classify | null {
    return this.d.classify();
  }

  /** Sort messages now (reusing what polling already sorted). Never archives anything. */
  async sort(items: MailSummary[]): Promise<Triaged[]> {
    const known = new Map(this.st.triaged.map((t) => [`${t.account}|${t.id}`, t]));
    const todo = items.filter((m) => !known.has(`${m.account}|${m.id}`));
    const fresh = todo.length ? await triage(todo, this.d.classify()) : [];
    const by = new Map(fresh.map((t) => [`${t.account}|${t.id}`, t]));
    return items.map((m) => known.get(`${m.account}|${m.id}`) ?? by.get(`${m.account}|${m.id}`)!);
  }

  /** The merged calendar (or just these accounts' events without one). */
  allEvents(from: number, to: number): Promise<CalendarEvent[]> {
    return this.d.allEvents ? this.d.allEvents(from, to) : this.calendars.events(from, to);
  }

  /** Recent new mail sorted needs-you, newest first. */
  needsYou(since = 0): Triaged[] {
    return this.st.triaged.filter((t) => t.bucket === "needs_you" && t.date >= since);
  }

  triaged(since = 0): Triaged[] {
    return this.st.triaged.filter((t) => t.date >= since);
  }

  /** Forget a needs-you item (it was answered, archived or read through Argus). */
  settle(account: string, ids: string[]): void {
    const gone = new Set(ids);
    const before = this.st.triaged.length;
    this.st.triaged = this.st.triaged.filter((t) => !(t.account === account && gone.has(t.id) && t.bucket === "needs_you"));
    if (this.st.triaged.length !== before) this.saveState();
  }

  // ───────────── rules ─────────────

  rules(): MailRule[] {
    return this.st.rules.map((r) => ({ ...r }));
  }

  addRule(r: Omit<MailRule, "id" | "createdAt">): MailRule {
    if (!r.from?.trim() && !r.subject?.trim()) throw new MailError("Say which mail the rule is for: a sender (or domain) or words in the subject.");
    if (r.action === "label" && !r.label?.trim()) throw new MailError("Which label?");
    if (this.st.rules.length >= 50) throw new MailError("There are already 50 rules; remove one first.");
    const rule: MailRule = { id: `r${this.now().toString(36)}`, ...(r.from?.trim() ? { from: r.from.trim() } : {}), ...(r.subject?.trim() ? { subject: r.subject.trim() } : {}), ...(r.account ? { account: r.account } : {}), action: r.action, ...(r.label?.trim() ? { label: r.label.trim() } : {}), createdAt: this.now() };
    this.st.rules.push(rule);
    this.saveState();
    this.onChange();
    return rule;
  }

  removeRule(id: string): MailRule | undefined {
    const r = this.st.rules.find((x) => x.id === id);
    if (!r) return undefined;
    this.st.rules = this.st.rules.filter((x) => x.id !== id);
    this.saveState();
    this.onChange();
    return r;
  }

  // ───────────── notices ─────────────

  private told(key: string): boolean {
    return key in this.st.told;
  }

  private queue(n: Notice): void {
    if (this.told(n.key) || this.pending.some((p) => p.key === n.key)) return;
    if (this.d.raise) {
      // The engine owns it from here (judging, holding, dedupe); remember it so it isn't raised twice.
      this.pending.push(n);
      this.markTold(n.key, this.now());
      try {
        this.d.raise(n);
      } catch (e) {
        this.d.log.warn("mail notice failed", { key: n.key, err: errMsg(e) });
      }
      return;
    }
    this.pending.push(n);
  }

  private queueMailNotice(items: Triaged[]): void {
    const now = this.now();
    const names = [...new Set(items.map((t) => t.from))];
    const clip = (s: string) => (s.length > 70 ? `${s.slice(0, 69)}…` : s);
    const key = `mail:${items.map((t) => t.id).sort().join(",").slice(0, 200)}`;
    const one = items.length === 1 ? items[0] : null;
    const who = names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
    this.queue({
      key,
      source: "mail",
      title: one ? `Email from ${one.from}` : `${items.length} emails need you`,
      body: one ? `${clip(one.subject || "(no subject)")}${one.why ? ` (${one.why})` : ""}` : items.slice(0, 4).map((t) => `${t.from}: ${clip(t.subject || "(no subject)")}`).join("\n"),
      speech: one ? `An email from ${one.from} needs you.` : `${items.length} emails need you, from ${who}.`,
      urgent: false,
      createdAt: now,
      expiresAt: now + 6 * 3600_000,
    });
  }

  /** Calendar sync: changes others made and conflicts in the next two days, as notices. */
  async checkCalendars(): Promise<{ changes: CalChange[]; conflicts: Conflict[] }> {
    const changes = await this.calendars.sync();
    const zone = this.d.zone();
    const now = this.now();
    const year = wallOf(now, zone).y;
    if (!this.st.config.calendarNotices) return { changes, conflicts: [] };
    for (const c of changes) {
      const e = c.event;
      const when = `${fmtDay(wallOf(e.start, zone), year)} ${fmtHm(wallOf(e.start, zone))}`;
      const by = e.organizer ? ` by ${e.organizer.name || e.organizer.email}` : "";
      const soon = e.start - now < 3 * 3600_000;
      if (c.kind === "cancelled")
        this.queue({ key: `calcancel:${c.account}:${e.id}`, source: "mail", title: "Meeting cancelled", body: `${e.title} (${when}) was cancelled${by}.`, speech: `${e.title} was cancelled.`, urgent: soon, createdAt: now, expiresAt: e.start });
      else {
        const was = c.before ? `${fmtDay(wallOf(c.before.start, zone), year)} ${fmtHm(wallOf(c.before.start, zone))}` : "";
        this.queue({ key: `calmove:${c.account}:${e.id}:${e.start}`, source: "mail", title: "Meeting moved", body: `${e.title} is now ${when}${was ? ` (was ${was})` : ""}, moved${by}.`, speech: `${e.title} was moved to ${fmtHm(wallOf(e.start, zone))}${wallOf(e.start, zone).d !== wallOf(now, zone).d ? ` on ${fmtDay(wallOf(e.start, zone), year)}` : ""}.`, urgent: soon, createdAt: now, expiresAt: e.start });
      }
    }
    const conflicts = await this.conflicts(now, now + CONFLICT_DAYS * 86400_000);
    for (const c of conflicts) {
      const key = `calconf:${c.kind}:${c.a.id}|${c.b.id}:${c.a.start}:${c.b.start}`;
      this.queue({ key, source: "mail", title: c.kind === "overlap" ? "Calendar clash" : "Not enough time to get there", body: conflictText(c, zone, year), speech: c.kind === "overlap" ? `${c.a.title} and ${c.b.title} overlap ${wallOf(c.a.start, zone).d === wallOf(now, zone).d ? "today" : "tomorrow"}.` : `You won't make it from ${c.a.title} to ${c.b.title} in time.`, urgent: false, createdAt: now, expiresAt: c.a.start });
    }
    return { changes, conflicts };
  }

  /** Conflicts in [from, to) across every calendar. */
  async conflicts(from: number, to: number): Promise<Conflict[]> {
    if (!this.d.allEvents) return [];
    const ev = (await this.d.allEvents(from, to)).filter((e) => e.end !== undefined && e.end > this.now());
    return findConflicts(ev, { zone: this.d.zone(), travel: this.d.travel, work: this.st.config.work, bufferMin: this.st.config.bufferMin, now: this.now() });
  }

  /** The notice engine's pull: notices waiting now (drops expired ones). */
  due(now: number): Notice[] {
    this.pending = this.pending.filter((n) => n.expiresAt === undefined || n.expiresAt > now);
    return [...this.pending];
  }

  /** The engine gave (or dropped) it. */
  markTold(key: string, at: number): void {
    const had = this.pending.length;
    this.pending = this.pending.filter((n) => n.key !== key);
    if (had === this.pending.length) return;
    this.st.told[key] = at;
    for (const [k, t] of Object.entries(this.st.told)) if (at - t > 14 * 86400_000) delete this.st.told[k];
    this.saveState();
  }
}

/** Two notice sources (people's dates and mail) behind the engine's one `dates` hook. */
export function joinNoticeSources(...srcs: { due(now: number, canText: boolean): Notice[]; markTold(key: string, at: number): void }[]): { due(now: number, canText: boolean): Notice[]; markTold(key: string, at: number): void } {
  const owner = new Map<string, number>();
  return {
    due(now, canText) {
      const out: Notice[] = [];
      srcs.forEach((s, i) => {
        for (const n of s.due(now, canText)) {
          owner.set(n.key, i);
          out.push(n);
        }
      });
      return out;
    },
    markTold(key, at) {
      const i = owner.get(key);
      owner.delete(key);
      if (i !== undefined) srcs[i].markTold(key, at);
      else for (const s of srcs) s.markTold(key, at);
    },
  };
}
