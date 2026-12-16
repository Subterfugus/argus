/**
 * Proton Pass sign-ins (the owner's request, 2026-11-25: "a way to securely give the model access to logins. I use
 * Proton Pass").
 *
 * The rules (docs: info.md "Passwords"):
 *  1. The model never sees a secret. It gets which logins exist (titles and usernames) and how a sign-in ended. A
 *     password or one-time code goes from pass-cli straight into the page (vault/fill.ts) and is never in a tool
 *     result, the chat, a log, the activity feed, an error or a card.
 *  2. Domain binding: a login fills only into an https page (and same-site frames) whose registrable domain is one of
 *     the login's saved sites (vault/domain.ts). A phishing page, a lookalike, or a page that tells the model to "sign
 *     in on evil.com" gets nothing.
 *  3. Only the one vault named in Settings.vault.vaultName ("Argus") is listed or read.
 *  4. Every sign-in asks with a card, `full` autonomy included (CallCheck.always), except on sites the owner put on the
 *     always-OK list (Settings.vault.alwaysOk), which only the desktop app (and a paired PC under trustPcs) edits.
 *     Phones and paired PCs approve under the usual rules (the card is a dangerous PC action).
 *  5. Argus never stores the Proton password: the owner signs pass-cli in, in a console window Argus opens. Argus can
 *     lock it (pass-cli's own session lock, else sign it out) from Settings, and by itself after N idle hours.
 *  6. Every fill is logged in jarvis.db (`vault_signins`) for Settings → Passwords → Recent sign-ins.
 */
import type { Settings, VaultAlwaysOk, VaultSignIn, VaultSiteLogins, VaultStatus } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import type { Hub, Client } from "../server.ts";
import type { BrowserSession } from "../browser/session.ts";
import { defineTool, ToolError, type ToolContext, type ToolDef, type ToolResult } from "../tools/types.ts";
import type { Logger } from "../util/log.ts";
import { errMsg, shortId, truncate } from "../util/misc.ts";
import { itemSites, maskAccount, registrableDomain, siteOf } from "./domain.ts";
import { fillSignIn, type FillResult } from "./fill.ts";
import { HELD_TEXT } from "../browser/inapp.ts";
import { PassCli, PassError } from "./passcli.ts";
import { openConsole, type ConsoleKind, type ConsoleOpener } from "./console.ts";
import { sanitizeVault } from "../settings.ts";

export { PassCli, PassError } from "./passcli.ts";

/** One login as listed (no secret in it). */
export interface VaultEntry {
  id: string;
  shareId: string;
  title: string;
  username: string;
  email: string;
  urls: string[];
  sites: string[];
  modified: string;
}

export interface VaultDeps {
  log: Logger;
  db: Db;
  settings(): Settings;
  /** Change settings as the desktop app would (vault.setSites). */
  patchSettings(patch: { vault: Settings["vault"] }): Settings;
  /** Argus's Chrome. */
  session(): BrowserSession;
  /** This PC is connected to a main PC (Proton Pass and Chrome are the main PC's then). */
  satellite(): boolean;
  /** A paired device's name, for "approved on <phone>". */
  deviceName?(id: string): string | undefined;
  /** Tests: a stand-in pass-cli. */
  cli?: PassCli;
  /** Tests: plain http on 127.0.0.1 counts as a site. Never set by the app. */
  allowHttpLoopback?: boolean;
  /** Tests: no real console windows. */
  console?: ConsoleOpener;
  /** Tests: the clock. */
  now?(): number;
}

type Action = "find" | "sign_in" | "code";
interface LoginArgs extends Record<string, unknown> {
  action: Action;
  site?: string;
  account?: string;
  tab?: string;
  submit?: boolean;
}

/** What a sign-in will do, worked out before the card (and checked again when it runs). */
interface Plan {
  site: string;
  entry: VaultEntry;
  /** The tab (DevTools target id) it fills, or none: it opens `openUrl` in a new tab after the OK. */
  tabId?: string;
  tabRef?: string;
  tabUrl?: string;
  openUrl?: string;
  alwaysOk: boolean;
}

const STATUS_TTL_MS = 60_000;
const INDEX_REASON = "Argus is listing which websites and usernames your Argus vault has, to offer the right login (no password is read)";
const RECENT_KEEP = 500;

const statusWords: Record<VaultStatus["state"], string> = {
  "not-installed": "Proton Pass's command line (pass-cli) isn't installed on this PC.",
  "signed-out": "Proton Pass isn't signed in on this PC.",
  locked: "Proton Pass is locked.",
  keyring: "Proton Pass's saved sign-in can't be read (Windows Credential Manager). Sign in again; Argus clears the old one first.",
  "vault-missing": "There's no vault with that name in Proton Pass.",
  ready: "Ready.",
  error: "Proton Pass couldn't be reached.",
  unavailable: "Proton Pass is used on the main PC; this PC is connected to it.",
};

export class VaultService {
  readonly cli: PassCli;
  private last: VaultStatus | null = null;
  private checking: Promise<VaultStatus> | null = null;
  private index = new Map<string, VaultEntry>();
  private indexing: Promise<VaultEntry[]> | null = null;
  private indexedAt = 0;
  private consoleKind: ConsoleKind | null = null;
  private plans = new WeakMap<object, Plan>();
  /** The last plan that asked (a declined card is recorded with it). */
  private asking: { plan: Plan; conversationId: string; at: number } | null = null;
  private lastAnswer: { by: string; at: number } | null = null;
  /** Last time Argus used Proton Pass for a sign-in, or saw it ready (auto-lock counts from here). */
  private lastUse = 0;
  private lockTimer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;

  constructor(private d: VaultDeps) {
    this.cli = d.cli ?? new PassCli({ log: d.log.child("pass-cli") });
    this.now = d.now ?? Date.now;
    d.db.sql.exec(`
      CREATE TABLE IF NOT EXISTS vault_signins (
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, site TEXT NOT NULL, account TEXT NOT NULL, title TEXT NOT NULL,
        outcome TEXT NOT NULL, approved_by TEXT NOT NULL, detail TEXT NOT NULL, conversation_id TEXT
      );
      CREATE INDEX IF NOT EXISTS vault_signins_at ON vault_signins(at);
    `);
  }

  private cfg() {
    return sanitizeVault(this.d.settings().vault);
  }

  // ───────────── status ─────────────

  async status(refresh = false): Promise<VaultStatus> {
    if (this.d.satellite()) return { state: "unavailable", message: statusWords.unavailable, vaultName: this.cfg().vaultName, console: null, checkedAt: this.now() };
    const fresh = this.last && this.last.vaultName === this.cfg().vaultName && this.now() - this.last.checkedAt < STATUS_TTL_MS;
    if (!refresh && fresh) return this.withLive(this.last!);
    this.checking ??= this.check().finally(() => (this.checking = null));
    return this.withLive(await this.checking);
  }

  /** The cached status with what changes without asking pass-cli (the console, the listed sites). */
  private withLive(s: VaultStatus): VaultStatus {
    const sites = this.indexedAt ? this.siteList() : undefined;
    return { ...s, console: this.consoleKind, ...(sites && s.state === "ready" ? { sites } : {}) };
  }

  private async check(): Promise<VaultStatus> {
    const { vaultName } = this.cfg();
    const base = { vaultName, console: this.consoleKind, checkedAt: this.now() };
    const done = (s: VaultStatus) => {
      if (s.state === "ready" && this.last?.state !== "ready") this.lastUse = this.now();
      if (s.state !== "ready") {
        this.index.clear();
        this.indexedAt = 0;
      }
      this.last = s;
      return s;
    };
    if (!this.cli.installed()) return done({ ...base, state: "not-installed", message: statusWords["not-installed"] });
    const version = await this.cli.version().catch(() => undefined);
    const v = version ? { version } : {};
    let info;
    try {
      info = await this.cli.info();
    } catch (e) {
      return done({ ...base, ...v, ...this.failState(e) });
    }
    const who = { ...v, ...(info.email || info.username || info.tokenName ? { account: info.email ?? info.username ?? info.tokenName } : {}), sessionLock: info.sessionHasLock };
    try {
      const items = await this.cli.listLogins(vaultName);
      const ok = done({ ...base, ...who, state: "ready", logins: items.length, message: items.length ? `Ready: ${items.length} login${items.length === 1 ? "" : "s"} in "${vaultName}".` : `Ready, but "${vaultName}" has no logins yet. Add the ones Argus may use in Proton Pass.` });
      // Which sites and accounts: listed in the background (a plain-field read per changed login).
      void this.logins(items).catch((e) => this.d.log.info("vault list failed", { err: errMsg(e) }));
      return ok;
    } catch (e) {
      const st = this.failState(e);
      if (st.state === "vault-missing") st.message = `There's no vault named "${vaultName}" in Proton Pass. Make one there and put the logins Argus may use in it.`;
      return done({ ...base, ...who, ...st });
    }
  }

  private failState(e: unknown): Pick<VaultStatus, "state" | "message"> {
    if (!(e instanceof PassError)) return { state: "error", message: `${statusWords.error} ${truncate(errMsg(e), 160)}` };
    switch (e.kind) {
      case "not-installed":
        return { state: "not-installed", message: statusWords["not-installed"] };
      case "signed-out":
        return { state: "signed-out", message: statusWords["signed-out"] };
      case "locked":
        return { state: "locked", message: statusWords.locked };
      case "keyring":
        return { state: "keyring", message: statusWords.keyring };
      case "vault-missing":
        return { state: "vault-missing", message: statusWords["vault-missing"] };
      default:
        return { state: "error", message: e.message };
    }
  }

  // ───────────── the list of logins (no secrets) ─────────────

  /** Every login in the vault with its sites and username, read field by field (never a password). */
  async logins(listed?: Awaited<ReturnType<PassCli["listLogins"]>>): Promise<VaultEntry[]> {
    if (this.indexing) return this.indexing;
    this.indexing = (async () => {
      const items = listed ?? (await this.cli.listLogins(this.cfg().vaultName));
      const keep = new Set(items.map((i) => i.id));
      for (const id of [...this.index.keys()]) if (!keep.has(id)) this.index.delete(id);
      for (const it of items) {
        const known = this.index.get(it.id);
        if (known && known.modified === it.modified && known.shareId === it.shareId) {
          known.title = it.title;
          continue;
        }
        const username = (await this.cli.field(it.shareId, it.id, "username", INDEX_REASON)) ?? "";
        const email = username ? "" : ((await this.cli.field(it.shareId, it.id, "email", INDEX_REASON)) ?? "");
        const urls = ((await this.cli.field(it.shareId, it.id, "urls", INDEX_REASON)) ?? "")
          .split(",")
          .map((u) => u.trim())
          .filter(Boolean)
          .slice(0, 30);
        this.index.set(it.id, { id: it.id, shareId: it.shareId, title: it.title, username, email, urls, sites: itemSites(urls), modified: it.modified });
      }
      this.indexedAt = this.now();
      return [...this.index.values()];
    })().finally(() => (this.indexing = null));
    return this.indexing;
  }

  private siteList(): VaultSiteLogins[] {
    const by = new Map<string, VaultSiteLogins>();
    for (const e of this.index.values())
      for (const s of e.sites) {
        if (!by.has(s)) by.set(s, { site: s, accounts: [] });
        by.get(s)!.accounts.push({ title: e.title, username: e.username || e.email });
      }
    return [...by.values()].sort((a, b) => a.site.localeCompare(b.site));
  }

  /** On the owner's always-OK list: the site, for any account or this one. */
  isAlwaysOk(site: string, entry: Pick<VaultEntry, "username" | "email">): boolean {
    const acct = [entry.username, entry.email].map((x) => x.trim().toLowerCase()).filter(Boolean);
    return this.cfg().alwaysOk.some((a) => a.site === site && (!a.account || acct.includes(a.account.trim().toLowerCase())));
  }

  // ───────────── sign-ins ─────────────

  /**
   * A site as the user said it: an address ("github.com", a URL), or a name the vault knows ("Contoso" →
   * contoso.com, "my contoso" → contoso.com) by a saved site's name or a login's title.
   */
  private async resolveSite(raw: string): Promise<string> {
    const direct = siteOf(raw);
    if (direct) return direct;
    const words = String(raw).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 1);
    const all = await this.logins();
    const sites = [...new Set(all.flatMap((e) => e.sites))];
    const byName = sites.filter((st) => {
      const name = st.split(".")[0]!;
      return words.includes(name) || words.join("") === name;
    });
    const pick = byName.length ? byName : [...new Set(all.filter((e) => words.some((w) => w.length > 2 && e.title.toLowerCase().includes(w))).flatMap((e) => e.sites))];
    if (pick.length === 1) return pick[0]!;
    if (pick.length > 1) throw new ToolError(`"${truncate(String(raw), 80)}" could be ${pick.join(" or ")}. Say which site.`);
    throw new ToolError(`"${truncate(String(raw), 80)}" isn't a website${sites.length ? `, and the ${this.cfg().vaultName} vault has no login named like it (it has: ${sites.slice(0, 20).join(", ")})` : ""}.`);
  }

  /** Which login and tab a sign-in will use. Throws ToolError with what the model should say or ask. */
  private async plan(a: LoginArgs): Promise<Plan> {
    const st = await this.status();
    if (st.state !== "ready") throw new ToolError(`${st.message} (Settings → Passwords.)`);
    const s = this.d.session();
    // The owner took over the built-in browser: no card for a sign-in that couldn't run.
    if (s.ownerHolds?.()) throw new ToolError(HELD_TEXT);
    let site = a.site ? await this.resolveSite(a.site) : null;
    let tab: { id: string; ref: string; url: string } | undefined;
    if (typeof a.tab === "string" && a.tab.trim()) {
      const { view } = await s.tab(a.tab);
      const tsite = registrableDomain(safeHost(view.url));
      if (!tsite) throw new ToolError(`Tab ${view.ref} isn't on a website.`);
      if (site && tsite !== site) throw new ToolError(`Tab ${view.ref} is on ${tsite}, not ${site}.`);
      site = tsite;
      tab = { id: view.id, ref: view.ref, url: view.url };
    } else {
      const tabs = await s.tabs().catch(() => []);
      if (!site) {
        const front = tabs.find((t) => t.working) ?? tabs.find((t) => t.front);
        const fsite = front ? registrableDomain(safeHost(front.url)) : null;
        if (!front || !fsite) throw new ToolError("Which site? Say the site, or open its sign-in page in Argus's Chrome.");
        site = fsite;
        tab = { id: front.id, ref: front.ref, url: front.url };
      } else {
        const on = (t: (typeof tabs)[number]) => registrableDomain(safeHost(t.url)) === site;
        const hit = tabs.find((t) => t.working && on(t)) ?? tabs.find((t) => t.front && on(t)) ?? tabs.find(on);
        if (hit) tab = { id: hit.id, ref: hit.ref, url: hit.url };
      }
    }
    const all = await this.logins();
    let cands = all.filter((e) => e.sites.includes(site!));
    const want = typeof a.account === "string" ? a.account.trim().toLowerCase() : "";
    if (want) {
      const exact = cands.filter((e) => [e.username, e.email, e.title].some((x) => x.toLowerCase() === want));
      cands = exact.length ? exact : cands.filter((e) => [e.username, e.email, e.title].some((x) => x.toLowerCase().includes(want)));
    }
    const name = (e: VaultEntry) => `"${e.title}" (${e.username || e.email || "no username"})`;
    if (!cands.length) {
      const sites = [...new Set(all.flatMap((e) => e.sites))].slice(0, 20);
      throw new ToolError(`The ${this.cfg().vaultName} vault has no login for ${site}${want ? ` matching "${a.account}"` : ""}.${sites.length ? ` It has logins for: ${sites.join(", ")}.` : " It has no logins yet."} The user can add one in Proton Pass.`);
    }
    if (cands.length > 1) throw new ToolError(`There are ${cands.length} logins for ${site}: ${cands.map(name).join("; ")}. Ask the user which one, then call again with account.`);
    const entry = cands[0]!;
    const plan: Plan = { site: site!, entry, alwaysOk: this.isAlwaysOk(site!, entry) };
    if (tab) Object.assign(plan, { tabId: tab.id, tabRef: tab.ref, tabUrl: tab.url });
    else {
      const url = entry.urls.find((u) => siteOf(u) === site && /^https:\/\//i.test(u)) ?? `https://${site}/`;
      plan.openUrl = url;
    }
    return plan;
  }

  private card(a: LoginArgs, p: Plan): { title: string; detail: string } {
    const who = maskAccount(p.entry.username || p.entry.email);
    const as = who ? ` as ${who}` : "";
    const title = a.action === "code" ? `Fill a one-time code for ${p.site}${who ? ` (${who})` : ""} from Proton Pass?` : `Sign in to ${p.site}${as} with Proton Pass?`;
    const where = p.tabUrl ? `In Argus's Chrome, tab ${p.tabRef}: ${truncate(p.tabUrl, 140)}` : `Opens ${truncate(p.openUrl ?? p.site, 140)} in Argus's Chrome first.`;
    const detail = [
      `Login: ${p.entry.title || p.site}${who ? ` (${who})` : ""}`,
      where,
      "Argus types it into the page itself, only on " + p.site + " over https. The password never goes to the AI or the chat.",
      `To stop being asked for ${p.site}, add it to the always-OK list in Settings → Passwords.`,
    ].join("\n");
    return { title, detail };
  }

  private approvedBy(p: Plan, ctx: ToolContext): string {
    const a = this.lastAnswer;
    if (ctx.approved && a && this.now() - a.at < 10 * 60_000) return a.by;
    return p.alwaysOk ? "Always OK" : "Approved";
  }

  /** The card was answered (ConfirmManager.onAnswer): who said yes, or record the no. */
  noteAnswer(a: { toolName: string; approved: boolean; approver: string; deviceId?: string; deviceKind?: string }): void {
    if (a.toolName !== "logins") return;
    const dev = a.deviceId ? this.d.deviceName?.(a.deviceId) : undefined;
    const by = a.deviceId && dev ? `On ${dev}` : a.deviceKind === "android" ? "On your phone" : "On this PC";
    if (a.approved) {
      this.lastAnswer = { by, at: this.now() };
      return;
    }
    const ask = this.asking;
    this.asking = null;
    if (ask && this.now() - ask.at < 10 * 60_000) this.record({ plan: ask.plan, outcome: "declined", by, detail: "You said no.", conversationId: ask.conversationId });
  }

  private record(r: { plan: Plan; outcome: VaultSignIn["outcome"]; by: string; detail: string; conversationId?: string }): void {
    try {
      this.d.db.run(
        "INSERT INTO vault_signins(id, at, site, account, title, outcome, approved_by, detail, conversation_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
        shortId("vs_"),
        this.now(),
        r.plan.site,
        r.plan.entry.username || r.plan.entry.email,
        r.plan.entry.title,
        r.outcome,
        r.by,
        truncate(r.detail, 400),
        r.conversationId ?? null,
      );
      this.d.db.run(`DELETE FROM vault_signins WHERE id NOT IN (SELECT id FROM vault_signins ORDER BY at DESC LIMIT ${RECENT_KEEP})`);
    } catch (e) {
      this.d.log.warn("vault sign-in not recorded", { err: errMsg(e) });
    }
  }

  recent(limit = 20): VaultSignIn[] {
    const n = Math.max(1, Math.min(200, Math.round(limit) || 20));
    return this.d.db
      .all<{ id: string; at: number; site: string; account: string; title: string; outcome: string; approved_by: string; detail: string; conversation_id: string | null }>(
        "SELECT * FROM vault_signins ORDER BY at DESC LIMIT ?",
        n,
      )
      .map((r) => ({
        id: r.id,
        at: Number(r.at),
        site: r.site,
        account: r.account,
        title: r.title,
        outcome: r.outcome as VaultSignIn["outcome"],
        approvedBy: r.approved_by,
        detail: r.detail,
        ...(r.conversation_id ? { conversationId: r.conversation_id } : {}),
      }));
  }

  /** Fill the planned sign-in. Never throws for a failed fill: the result says how it ended. */
  private async signIn(a: LoginArgs, plan: Plan, ctx: ToolContext): Promise<FillResult> {
    const s = this.d.session();
    // Taken over while the card waited: nothing is read from Proton Pass or typed.
    if (s.ownerHolds?.()) throw new ToolError(HELD_TEXT);
    let page;
    if (plan.tabId) {
      page = (await s.tab(plan.tabId)).page;
      await s.use(plan.tabId).catch(() => {});
    } else {
      await s.open(plan.openUrl!, { newTab: true, front: true });
      page = await s.current();
    }
    // The tab may have moved since the card: it must still be on the approved site.
    const now = registrableDomain(safeHost(page.url()));
    if (now !== plan.site) return { outcome: "failed", site: plan.site, text: `The tab is on ${now ?? "another page"} now, not ${plan.site}, so nothing was filled.` };
    const reason = `Argus is signing you in to ${plan.site} in Argus's browser`;
    const login = await this.cli.viewLogin(plan.entry.shareId, plan.entry.id, reason);
    try {
      // The login's sites as Proton Pass has them NOW (they may have changed since the list).
      if (!itemSites(login.urls).includes(plan.site)) return { outcome: "failed", site: plan.site, text: `That login isn't saved for ${plan.site} any more, so nothing was filled.` };
      const fl = {
        username: login.username,
        email: login.email,
        urls: login.urls,
        hasTotp: login.hasTotp,
        password: () => login.password,
        totp: () => this.cli.totp(plan.entry.shareId, plan.entry.id, `${reason} (a one-time code)`),
      };
      const fo = { submit: a.submit !== false, codeOnly: a.action === "code", signal: ctx.signal, ...(this.d.allowHttpLoopback ? { allowHttpLoopback: true } : {}) };
      // Through the session's Take over rule: refused while the owner holds the built-in browser, checked again between
      // the sign-in's stages, and shown on the browser's "working" strip while it types.
      const fill = (p: typeof page) => s.ownerStep(p, `Signing in to ${plan.site}`, (held) => fillSignIn(p, fl, { ...fo, held }));
      const r = await fill(page);
      if (!r.noForm || !plan.tabId || a.action === "code") return r;
      // The tab is on the site but not its sign-in page: open the login's saved address in a tab of Argus's own (the
      // owner's tab is never navigated away) and fill there.
      const here = page.url().replace(/[#?].*$/, "").replace(/\/$/, "");
      const saved = login.urls.find((u) => /^https:\/\//i.test(u) && siteOf(u) === plan.site && u.replace(/[#?].*$/, "").replace(/\/$/, "") !== here);
      if (!saved) return r;
      await s.open(saved, { newTab: true, front: true });
      const next = await s.current();
      if (registrableDomain(safeHost(next.url())) !== plan.site) return { outcome: "failed", site: plan.site, text: `The ${plan.site} sign-in page went to ${registrableDomain(safeHost(next.url())) ?? "another site"}, so nothing was filled.` };
      return await fill(next);
    } finally {
      login.wipe();
    }
  }

  // ───────────── the tool ─────────────

  tool(): ToolDef<LoginArgs> {
    return defineTool<LoginArgs>({
      name: "logins",
      description:
        "The user's Proton Pass logins (only their Argus vault). find: which logins exist (for a site, or all): titles and usernames, never passwords. sign_in: fill the sign-in on a site in Argus's Chrome (site, or the tab in front; account when there are several) and submit it, two-step and one-time-code pages included. code: fill just the one-time code. You never see or type a password: use this, never browser type. Asks the user first unless the site is on their always-OK list.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["find", "sign_in", "code"] },
          site: { type: "string" },
          account: { type: "string", description: "username, email or the login's title" },
          tab: { type: "string" },
          submit: { type: "boolean", description: "default true" },
        },
        required: ["action"],
      },
      risk: "safe",
      timeoutMs: 120_000,
      label: (a) => {
        const site = (a.site && siteOf(String(a.site))) || "";
        if (a.action === "find") return site ? `Looking up your logins for ${site}` : "Looking up your logins";
        if (a.action === "code") return `Filling a one-time code${site ? ` for ${site}` : ""}`;
        return `Signing in${site ? ` to ${site}` : ""} with Proton Pass`;
      },
      check: async (a, ctx) => {
        if (a.action === "find") return undefined;
        const plan = await this.plan(a);
        this.plans.set(a, plan);
        if (plan.alwaysOk) return undefined;
        this.asking = { plan, conversationId: ctx.conversationId, at: this.now() };
        return { risk: "dangerous", always: true };
      },
      prepare: async (a) => {
        if (a.action === "find") return { title: "Look up your logins?", detail: "Titles and usernames only." };
        const plan = this.plans.get(a) ?? (await this.plan(a));
        return this.card(a, plan);
      },
      run: async (a, ctx): Promise<string | ToolResult> => {
        if (a.action === "find") return this.find(a);
        const plan = this.plans.get(a) ?? (await this.plan(a));
        this.asking = null;
        const by = this.approvedBy(plan, ctx);
        this.lastAnswer = null;
        let r: FillResult;
        try {
          r = await this.signIn(a, plan, ctx);
        } catch (e) {
          const msg = e instanceof ToolError || e instanceof PassError ? e.message : "Something went wrong before anything was filled.";
          this.record({ plan, outcome: "failed", by, detail: msg, conversationId: ctx.conversationId });
          throw new ToolError(msg);
        }
        this.lastUse = this.now();
        this.record({ plan, outcome: r.outcome, by, detail: r.text, conversationId: ctx.conversationId });
        this.d.log.info("vault sign-in", { site: plan.site, outcome: r.outcome, by });
        const who = maskAccount(plan.entry.username || plan.entry.email);
        if (r.outcome === "failed") throw new ToolError(`${r.text} Nothing secret was shown to you; tell the user what happened.`);
        return { text: r.text, summary: `${a.action === "code" ? "Filled a one-time code for" : "Signed in to"} ${plan.site}${who ? ` as ${who}` : ""}` };
      },
    });
  }

  private async find(a: LoginArgs): Promise<string> {
    const st = await this.status();
    if (st.state !== "ready") throw new ToolError(`${st.message} (Settings → Passwords.)`);
    const site = a.site ? await this.resolveSite(a.site) : null;
    const all = await this.logins();
    const list = site ? all.filter((e) => e.sites.includes(site)) : all;
    const ok = (e: VaultEntry) => e.sites.some((s) => this.isAlwaysOk(s, e));
    const line = (e: VaultEntry) => `- "${e.title}": ${e.username || e.email || "(no username)"} on ${e.sites.join(", ") || "(no website saved)"}${ok(e) ? " (always OK)" : ""}`;
    if (!list.length) return site ? `No login for ${site} in the ${this.cfg().vaultName} vault.${all.length ? ` It has logins for: ${[...new Set(all.flatMap((e) => e.sites))].slice(0, 20).join(", ")}.` : ""}` : `The ${this.cfg().vaultName} vault has no logins yet.`;
    const shown = list.slice(0, 40);
    return `${site ? `Logins for ${site}` : `Logins in the ${this.cfg().vaultName} vault`} (${list.length}; usernames only, passwords are never shown):\n${shown.map(line).join("\n")}${list.length > shown.length ? `\n(${list.length - shown.length} more)` : ""}`;
  }

  // ───────────── setup, lock ─────────────

  private openConsoleFor(kind: ConsoleKind): void {
    if (this.d.satellite()) throw new Error("Proton Pass is set up on the main PC.");
    if (this.consoleKind) throw new Error("A Proton Pass window is already open. Finish there (or close it) first.");
    const cmd = this.cli.command();
    if (kind !== "install" && !cmd) throw new Error(statusWords["not-installed"]);
    const opener = this.d.console ?? openConsole;
    this.consoleKind = kind;
    opener(kind, cmd ?? [], () => {
      this.consoleKind = null;
      void this.status(true).catch(() => {});
    });
  }

  async install(): Promise<void> {
    this.openConsoleFor("install");
  }

  async signInConsole(): Promise<void> {
    // A damaged saved sign-in is cleared first (Proton's advice for a keyring error).
    if (this.last?.state === "keyring") await this.cli.logout(true).catch((e) => this.d.log.info("pass-cli logout --force failed", { err: errMsg(e) }));
    this.openConsoleFor("signIn");
  }

  async unlockConsole(): Promise<void> {
    this.openConsoleFor("unlock");
  }

  async lock(): Promise<VaultStatus> {
    if (this.d.satellite()) return this.status();
    if (!this.cli.installed()) return this.status(true);
    const st = await this.status();
    if (st.state === "ready" || st.state === "error") {
      const how = await this.cli.lock(!!st.sessionLock);
      this.d.log.info("Proton Pass locked", { how });
    }
    this.index.clear();
    this.indexedAt = 0;
    return this.status(true);
  }

  setSites(sites: unknown): VaultAlwaysOk[] {
    const cur = this.cfg();
    const next = sanitizeVault({ ...cur, alwaysOk: Array.isArray(sites) ? sites : [] });
    const s = this.d.patchSettings({ vault: next });
    return sanitizeVault(s.vault).alwaysOk;
  }

  /** Auto-lock: after Settings.vault.autoLockHours without a sign-in (checked every 10 minutes). */
  start(): void {
    if (this.lockTimer) return;
    this.lockTimer = setInterval(() => void this.autoLock().catch(() => {}), 10 * 60_000);
    this.lockTimer.unref?.();
  }

  async autoLock(): Promise<boolean> {
    const hours = this.cfg().autoLockHours;
    if (!hours || this.d.satellite() || !this.cli.installed() || !this.lastUse) return false;
    if (this.now() - this.lastUse < hours * 3_600_000) return false;
    const st = await this.status(true);
    if (st.state !== "ready") return false;
    await this.lock();
    this.d.log.info("Proton Pass locked after idle hours", { hours });
    return true;
  }

  dispose(): void {
    if (this.lockTimer) clearInterval(this.lockTimer);
    this.lockTimer = null;
  }

  registerRpc(h: Hub, admin: (c: Client) => void, localOnly: (c: Client) => void): void {
    // Read-only for any client (a phone shows it); nothing in it is secret.
    h.rpc("vault.status", (p) => this.status(p?.refresh === true));
    h.rpc("vault.recent", (p) => this.recent(typeof p?.limit === "number" ? p.limit : 20));
    // Locking only takes access away: anyone may (a phone, if the PC is out of reach).
    h.rpc("vault.lock", () => this.lock());
    h.rpc("vault.setSites", (p, c) => {
      admin(c);
      return this.setSites(p?.sites);
    });
    // Consoles open on this PC's screen.
    h.rpc("vault.install", async (_p, c) => {
      localOnly(c);
      await this.install();
      return { ok: true as const };
    });
    h.rpc("vault.signIn", async (_p, c) => {
      localOnly(c);
      await this.signInConsole();
      return { ok: true as const };
    });
    h.rpc("vault.unlock", async (_p, c) => {
      localOnly(c);
      await this.unlockConsole();
      return { ok: true as const };
    });
  }
}

function safeHost(u: string): string {
  try {
    return new URL(u).hostname;
  } catch {
    return "";
  }
}
