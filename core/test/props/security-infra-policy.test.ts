/**
 * Who may do what (src/autonomy.ts): decideCall, turnOrigin, adminClient, ConfirmManager, parseYesNo.
 *
 * decideCall and turnOrigin are functions of a handful of flags, so their rules are checked over every input
 * (exhaustive = proved). Bugs behind them: R03 (a paired token approving its own dangerous PC action), R14 (an
 * uncertain spoken answer taken as yes), 53c8304 (device turns and outside text must ask), 598f692 / 0836e73 (a
 * phone's token claiming to be a PC), 9e1907f ("no problem" / "yes but" misread).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import type { AutonomyMode, AutonomyTier, ChatMessage, Risk } from "@jarvis/protocol";
import { adminClient, approvalScope, ConfirmError, ConfirmManager, decideCall, parseYesNo, seesComputerUse, trustedPhone, turnOrigin, type CallFacts, type Decision } from "../../src/autonomy.ts";

const MODES: AutonomyMode[] = ["full", "auto", "confirm-risky", "confirm-all"];
const TIERS: AutonomyTier[] = ["frontier", "standard"];
const RISKS: Risk[] = ["safe", "risky", "dangerous"];
const FLAGS = ["phoneMayApprove", "granted", "alwaysConfirm", "fromDevice", "pcScoped", "tainted", "ask", "fileTool", "viaCall", "ownerOnly"] as const;

/** Every CallFacts there is (4 × 2 × 3 × 2^10 = 24,576). */
function* allFacts(): Generator<CallFacts> {
  for (const mode of MODES)
    for (const tier of TIERS)
      for (const risk of RISKS)
        for (let bits = 0; bits < 1 << FLAGS.length; bits++) {
          const f: CallFacts = { mode, tier, risk };
          FLAGS.forEach((k, i) => {
            if (!(bits & (1 << i))) return;
            if (k === "tainted") f.tainted = "a web page";
            else if (k === "ask") f.ask = "the tool's own reason";
            else (f as unknown as Record<string, boolean>)[k] = true;
          });
          yield f;
        }
}
const strict = (d: Decision) => (d === "confirm" ? 1 : 0);
const dec = (f: CallFacts) => decideCall(f).decision;

test("proof (exhaustive): a turn from a paired device is never allowed more than the same turn at this PC", () => {
  for (const f of allFacts()) if (f.fromDevice) assert.ok(strict(dec(f)) >= strict(dec({ ...f, fromDevice: false })), JSON.stringify(f));
});

test("proof (exhaustive): outside text, a tool's own reason, alwaysConfirm and a phone call only ever add asking", () => {
  for (const f of allFacts()) {
    for (const k of ["tainted", "ask", "alwaysConfirm", "viaCall"] as const) {
      if (!f[k]) continue;
      const without = { ...f };
      delete without[k];
      assert.ok(strict(dec(f)) >= strict(dec(without)), `${k}: ${JSON.stringify(f)}`);
    }
  }
});

test("proof (exhaustive): the standard tier never gets more than the frontier tier; a grant never gets more than no grant… for risky only", () => {
  for (const f of allFacts()) {
    if (f.tier === "standard") assert.ok(strict(dec(f)) >= strict(dec({ ...f, tier: "frontier" })), JSON.stringify(f));
    // A remembered grant never lets a dangerous call through that would otherwise ask.
    if (f.granted && f.risk === "dangerous") assert.equal(dec(f), dec({ ...f, granted: false }), JSON.stringify(f));
  }
});

test("proof (exhaustive): the modes are ordered full ≤ auto ≤ confirm-risky ≤ confirm-all in how often they ask", () => {
  for (const f of allFacts()) {
    const i = MODES.indexOf(f.mode);
    if (i < MODES.length - 1) assert.ok(strict(dec(f)) <= strict(dec({ ...f, mode: MODES[i + 1]! })), JSON.stringify(f));
  }
});

test("proof (exhaustive): the hard rules hold in every mode", () => {
  for (const f of allFacts()) {
    const d = dec(f);
    if (f.alwaysConfirm) assert.equal(d, "confirm", "alwaysConfirm always asks");
    if (f.viaCall && f.risk !== "safe") assert.equal(d, "confirm", "anything not safe asked for on a phone call asks");
    // A device's dangerous PC-side call asks even in full (someone at the PC, or a trusted phone, has to tap).
    if (f.fromDevice && f.pcScoped && f.risk === "dangerous" && !f.fileTool) assert.equal(d, "confirm", JSON.stringify(f));
    // Outside text: risky and dangerous non-file calls ask, unless the user chose full.
    if (f.tainted && f.risk !== "safe" && !f.fileTool && f.mode !== "full") assert.equal(d, "confirm", JSON.stringify(f));
    if (f.mode === "confirm-all") assert.equal(d, "confirm");
    // The owner's file-tool choice: device and outside-text rules don't apply (tier and mode do).
    if (f.fileTool && !f.viaCall && !f.alwaysConfirm && !f.ask) assert.equal(d, dec({ ...f, fromDevice: false, tainted: undefined }), JSON.stringify(f));
  }
});

test("proof (exhaustive): ownerOnly (1.18) only ever removes a card, and only for a risky call in auto on a clean turn of this PC or a trusted phone", () => {
  for (const f of allFacts()) {
    if (!f.ownerOnly) continue;
    const without = { ...f };
    delete without.ownerOnly;
    const d = dec(f);
    assert.ok(strict(d) <= strict(dec(without)), `never adds asking: ${JSON.stringify(f)}`);
    if (d === dec(without)) continue;
    // Where it made a difference, every other rule was quiet.
    assert.equal(f.mode, "auto", JSON.stringify(f));
    assert.equal(f.risk, "risky", JSON.stringify(f));
    assert.ok(!f.alwaysConfirm && !f.viaCall && !f.ask, JSON.stringify(f));
    assert.ok(!f.tainted || f.fileTool, `outside text still asks: ${JSON.stringify(f)}`);
    assert.ok(!f.fromDevice || f.fileTool, `a device's turn still asks: ${JSON.stringify(f)}`);
  }
});

const SOURCES: (ChatMessage["source"] | undefined)[] = [undefined, "desktop-text", "desktop-voice", "phone-text", "phone-voice", "system", "pc-text", "pc-voice", "phone-share"];
const CLIENTS = [null, { auth: "local" as const, device: { id: "here" } }, { auth: "device" as const, device: { id: "p", kind: "android" } }, { auth: "device" as const, device: { id: "l", kind: "pc" } }, { auth: "device" as const, device: { id: "x" } }];

test("proof (exhaustive): turnOrigin: a paired PC's turn is always a device turn; a phone's only when the phone switch is off; this PC's never (unless a device edited it)", () => {
  for (const source of SOURCES)
    for (const client of CLIENTS)
      for (const via of [false, true])
        for (const phonesArePc of [false, true]) {
          const o = turnOrigin(source, client, via, phonesArePc);
          if (via) assert.equal(o.fromDevice, true);
          if (client?.auth === "device" && client.device.kind !== "android") assert.equal(o.fromDevice, true, "a paired PC (or a device of no kind) is never this PC");
          if (client?.auth === "device" && client.device.kind === "android") assert.equal(o.fromDevice, via || !phonesArePc);
          if (client?.auth === "local") assert.equal(o.fromDevice, via);
          if (!client && (source === "pc-text" || source === "pc-voice")) assert.equal(o.fromDevice, true);
          // Turning the phone switch off never makes a turn more trusted.
          if (phonesArePc) assert.ok(Number(turnOrigin(source, client, via, false).fromDevice) >= Number(o.fromDevice));
        }
});

test("proof (exhaustive): only this PC's app, or a paired PC with trustPcs on, is admin; a phone never is, whatever the settings", () => {
  for (const client of [...CLIENTS, undefined])
    for (const trustPcs of [undefined, true, false])
      for (const trustPhone of [undefined, true, false]) {
        const admin = adminClient(client, { trustPcs });
        if (client?.auth === "device" && client.device.kind === "android") assert.equal(admin, false);
        if (client?.auth === "device" && client.device.kind === undefined) assert.equal(admin, false);
        if (!client) assert.equal(admin, false);
        if (trustPcs === false) assert.equal(admin, client?.auth === "local");
        // trustedPhone is a phone (never a paired PC), and only while trustPhone isn't off.
        if (trustedPhone(client, { trustPhone })) assert.ok(client?.auth === "device" && client.device.kind === "android" && trustPhone !== false);
        if (seesComputerUse(client)) assert.ok(client?.auth === "local" || client?.device.kind === "android");
      }
});

/** A Db stand-in with just tool_grants. */
function fakeDb() {
  const grants = new Map<string, number>();
  return {
    grants,
    get: (_sql: string, name: string) => (grants.has(name) ? { x: 1 } : undefined),
    run: (sql: string, name: string, at?: number) => {
      if (sql.startsWith("DELETE")) return { changes: grants.delete(name) ? 1 : 0 };
      grants.set(name, at ?? 0);
      return { changes: 1 };
    },
    all: () => [...grants].map(([name, granted_at]) => ({ name, granted_at })),
  };
}

test("property (R03): no card for a dangerous PC action is ever approved by a paired PC, or by a phone without the phone switch; only risky tools approved at the PC are remembered", () => {
  const tool = fc.constantFrom("run_powershell", "write_file", "phone_send_sms", "call_and_talk", "set_volume", "email_send");
  const answer = fc.record({
    approved: fc.boolean(),
    remember: fc.boolean(),
    approver: fc.constantFrom("desktop" as const, "remote" as const),
    deviceId: fc.constantFrom(undefined, "phone1", "laptop1"),
    deviceKind: fc.constantFrom(undefined, "android", "pc"),
  });
  fc.assert(
    fc.property(tool, fc.constantFrom(...RISKS), fc.boolean(), fc.constantFrom(undefined, "laptop1"), answer, (toolName, risk, phones, runsOn, a) => {
      const db = fakeDb();
      const m = new ConfirmManager(db as never, { request() {}, resolved() {} });
      m.phoneMayApprove = () => phones;
      m.approverFor = () => runsOn;
      const { confirmId, outcome } = m.request({ toolName, risk, conversationId: "c", summary: "x" } as never);
      let threw = false;
      try {
        m.respond(confirmId, a.approved, a.remember, a.approver, a.deviceId, a.deviceKind);
      } catch (e) {
        threw = e instanceof ConfirmError;
        if (!threw) throw e;
      }
      m.cancelAll();
      const pcScoped = approvalScope(toolName, risk) === "desktop";
      const owner = !!a.deviceId && a.deviceId === runsOn;
      const mayApprove = a.approver === "desktop" || !pcScoped || owner || (phones && a.deviceKind === "android");
      if (a.approved && !mayApprove && !threw) return false;
      if (threw && (!a.approved || mayApprove)) return false;
      // Remembered only: approved, at the desktop, a risky tool.
      const remembered = db.grants.has(toolName);
      if (remembered !== (a.approved && a.remember && a.approver === "desktop" && risk === "risky" && !threw)) return false;
      return outcome instanceof Promise;
    }),
    { numRuns: 3000 },
  );
});

// ───────────── spoken yes/no (R14, 9e1907f) ─────────────

const YES = ["yes", "yeah", "yep", "sure", "ok", "okay", "go ahead", "do it", "please do", "absolutely", "of course", "correct", "confirm"];
const UNSURE = ["not sure", "maybe", "perhaps", "i guess", "i think so", "don't know", "no idea", "hmm", "um", "possibly", "probably", "let me think"];
const FILL = ["the", "lights", "and", "then", "it", "send", "email", "now", "please", "to", "him", "today", "but", "wait", "not", "no", "don't", "never", "ok", "sure"];
const words = (pool: string[], max: number) => fc.array(fc.constantFrom(...pool), { maxLength: max });
const punct = fc.constantFrom("", ",", ".", "!", "?", "…", " ");

test("property (R14): an answer that says it isn't sure is never a yes (or a no)", () => {
  fc.assert(
    fc.property(words([...YES, ...FILL], 4), fc.constantFrom(...UNSURE), words([...YES, ...FILL], 4), punct, (a, u, b, p) => parseYesNo([...a, u, ...b].join(" ") + p) === null),
    { numRuns: 4000 },
  );
});

test("property (R14): a negated yes ('not okay', 'don't, sure') is never approval", () => {
  fc.assert(
    fc.property(words(FILL, 3), fc.constantFrom("not", "don't", "never", "do not"), fc.constantFrom("ok", "okay", "sure", "right", "correct"), words(FILL, 3), (a, n, y, b) => parseYesNo([...a, n, y, ...b].join(" ")) !== true),
    { numRuns: 4000 },
  );
});

test("property (R14): past six words, only an answer that starts with yes/no counts", () => {
  fc.assert(
    fc.property(fc.array(fc.constantFrom(...FILL, ...YES), { minLength: 7, maxLength: 14 }), (ws) => {
      const r = parseYesNo(ws.join(" "));
      if (r === true) return /^(yes|yeah|yep|yup)$/.test(ws[0]!);
      if (r === false) return /^(no|nope|nah)$/.test(ws[0]!);
      return true;
    }),
    { numRuns: 4000 },
  );
});

test("property (9e1907f): a yes with a condition ('yes but…', 'okay, wait') is never a plain yes", () => {
  fc.assert(
    fc.property(fc.constantFrom(...YES), fc.constantFrom("but", "except", "instead", "wait", "hold on", "only if", "as long as"), words(FILL, 3), (y, c, rest) => parseYesNo([y, c, ...rest].join(" ")) !== true),
    { numRuns: 3000 },
  );
});

test("property: parseYesNo never throws and returns only true, false or null", () => {
  fc.assert(fc.property(fc.string({ maxLength: 120 }), (s) => [true, false, null].includes(parseYesNo(s))), { numRuns: 5000 });
});
