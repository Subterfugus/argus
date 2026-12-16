/**
 * mail.* RPCs for Settings → Email & calendars. The desktop app, and a paired PC while Settings.trustPcs is on
 * (`admin`, autonomy.ts requireAdmin). The client secret and the sign-ins themselves stay on this PC.
 */
import type { MailStatus } from "@jarvis/protocol";
import type { Client, Hub } from "../server.ts";
import { fmtHm } from "../calendar/zone.ts";
import { hint } from "./accounts.ts";
import type { MailService } from "./index.ts";
import { describeRule } from "./triage.ts";

const provider = (p: unknown): "google" | "microsoft" => {
  if (p === "google" || p === "microsoft") return p;
  throw new Error("Unknown provider.");
};

const hm = (s: unknown) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? ""));
  return m && +m[1] <= 24 && +m[2] < 60 ? { hh: +m[1], mm: +m[2] } : undefined;
};

export function mailStatus(svc: MailService): MailStatus {
  const g = svc.store.client("google");
  const m = svc.store.client("microsoft");
  const c = svc.config();
  return {
    clients: { google: g ? { clientIdHint: hint(g.clientId), hasSecret: !!g.clientSecret } : null, microsoft: m ? { clientIdHint: hint(m.clientId) } : null },
    accounts: svc.status(),
    config: { pollMinutes: c.pollMinutes, triage: c.triage, notify: c.notify, calendarNotices: c.calendarNotices, workStart: fmtHm(c.work.start), workEnd: fmtHm(c.work.end), workDays: c.work.days, bufferMin: c.bufferMin },
    rules: svc.rules().map((r) => ({ id: r.id, text: describeRule(r) })),
  };
}

export function mailRpc(h: Hub, svc: MailService, admin: (c: Client) => void): void {
  const localOnly = admin;
  h.rpc("mail.status", (_p, c) => (localOnly(c), mailStatus(svc)));

  h.rpc("mail.setClient", (p, c) => {
    localOnly(c);
    const kind = provider(p?.provider);
    const id = typeof p?.clientId === "string" ? p.clientId.trim() : "";
    if (!id) {
      svc.store.setClient(kind, null);
      return mailStatus(svc);
    }
    if (kind === "google") {
      if (!/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(id)) throw new Error("A Google client id ends in .apps.googleusercontent.com.");
      const secret = String(p?.clientSecret ?? "").trim();
      if (!/^[A-Za-z0-9_-]{10,100}$/.test(secret)) throw new Error("Paste the client secret too (it starts with GOCSPX-).");
      svc.store.setClient(kind, { clientId: id, clientSecret: secret });
    } else {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error("The Application (client) ID looks like 00000000-0000-0000-0000-000000000000.");
      svc.store.setClient(kind, { clientId: id });
    }
    return mailStatus(svc);
  });

  h.rpc("mail.connect", async (p, c) => {
    localOnly(c);
    return svc.connect(provider(p?.provider), { device: p?.device === true, ...(typeof p?.loginHint === "string" && p.loginHint.includes("@") ? { loginHint: p.loginHint.trim() } : {}) });
  });
  h.rpc("mail.connectStatus", (p, c) => (localOnly(c), svc.flow(String(p?.flowId ?? ""))));
  h.rpc("mail.cancelConnect", (p, c) => {
    localOnly(c);
    svc.cancelFlow(String(p?.flowId ?? ""));
    return { ok: true as const };
  });
  h.rpc("mail.disconnect", (p, c) => {
    localOnly(c);
    svc.disconnect(String(p?.id ?? ""));
    return mailStatus(svc);
  });
  h.rpc("mail.setConfig", (p, c) => {
    localOnly(c);
    const patch: Record<string, unknown> = { ...p };
    const s = hm(p?.workStart);
    const e = hm(p?.workEnd);
    if (s || e || Array.isArray(p?.workDays)) {
      const cur = svc.config().work;
      patch.work = { start: s ?? cur.start, end: e ?? cur.end, days: Array.isArray(p?.workDays) ? p.workDays : cur.days };
    }
    svc.setConfig(patch);
    return mailStatus(svc);
  });
  h.rpc("mail.removeRule", (p, c) => {
    localOnly(c);
    svc.removeRule(String(p?.id ?? ""));
    return mailStatus(svc);
  });
  h.rpc("mail.checkNow", async (_p, c) => {
    localOnly(c);
    await svc.poll();
    return mailStatus(svc);
  });
}
