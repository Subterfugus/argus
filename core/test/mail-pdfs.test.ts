/**
 * saveMailPdfs (src/mail/save-pdfs.ts) against stand-ins for Gmail and Graph, into temp folders: only the message's own
 * PDFs, through the account's signed calls, bounded, checked, named safely inside the folder, never overwriting, and
 * nothing twice. Nothing here reaches the network.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { GMAIL } from "../src/mail/gmail.ts";
import { GRAPH } from "../src/mail/graph.ts";
import type { FetchLike } from "../src/mail/http.ts";
import { MailService, type NewMail } from "../src/mail/index.ts";
import { looksPdf, MAX_PDF_BYTES, pdfFileName, saveMailPdfs } from "../src/mail/save-pdfs.ts";
import { MailError } from "../src/mail/types.ts";
import type { Logger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const NOW = Date.UTC(2026, 11, 16, 9, 0);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

const pdf = (s: string) => Buffer.from(`%PDF-1.7\n${s}\n%%EOF\n`, "latin1");

type Route = (url: URL) => Response | Promise<Response>;
function fakeWeb() {
  const routes: { re: RegExp; h: Route }[] = [];
  const calls: { method: string; url: string; auth?: string }[] = [];
  const fetchImpl: FetchLike = async (u, init = {}) => {
    const url = new URL(u);
    const method = (init.method ?? "GET").toUpperCase();
    calls.push({ method, url: url.toString(), auth: ((init.headers ?? {}) as Record<string, string>).authorization });
    for (const r of [...routes].reverse()) if (method === "GET" && r.re.test(url.toString())) return r.h(url);
    return json({ error: { message: `no route ${method} ${url}` } }, 404);
  };
  return { fetchImpl, calls, on: (re: RegExp, h: Route | object) => routes.push({ re, h: typeof h === "function" ? (h as Route) : () => json(h) }) };
}

function setup(kind: "google" | "microsoft") {
  const data = tempDir("jarvis-mailpdf-");
  const web = fakeWeb();
  const svc = new MailService({ dataDir: data, log: quiet, zone: () => "UTC", classify: () => null, fetch: web.fetchImpl, now: () => NOW });
  if (kind === "google") svc.store.setClient("google", { clientId: "1-a.apps.googleusercontent.com", clientSecret: "x" });
  else svc.store.setClient("microsoft", { clientId: "00000000-0000-0000-0000-000000000001" });
  const acct = svc.store.add(kind, "owner@example.com", { accessToken: "tok", refreshToken: "r", expiresAt: NOW + 3600_000 });
  const out = path.join(tempDir("jarvis-mailpdf-out-"), "Receipts");
  const mail = (over: Partial<NewMail> = {}): NewMail => ({
    account: acct.id,
    accountEmail: acct.email,
    provider: kind,
    id: "msg1",
    threadId: "t1",
    from: { email: "shop@example.com" },
    to: [{ email: "owner@example.com" }],
    subject: "Your receipt",
    date: NOW,
    text: "Thanks",
    newText: "Thanks",
    snippet: "Thanks",
    labels: [],
    bulk: false,
    attachments: [{ name: "receipt.pdf", size: 100, mime: "application/pdf" }],
    ...over,
  });
  return { svc, web, out, mail, acct };
}

const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/** A Gmail message: a PDF by attachmentId, a small inline PDF sent as octet-stream, a picture, and a forwarded email
 *  holding a PDF of its own. */
function gmailMessage(files: Record<string, Buffer>) {
  return {
    id: "msg1",
    threadId: "t1",
    payload: {
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/plain", body: { data: Buffer.from("Thanks").toString("base64url"), size: 6 } },
        { mimeType: "application/pdf", filename: "receipt.pdf", body: { attachmentId: "A1", size: files.A1.length } },
        { mimeType: "application/octet-stream", filename: "Invoice.PDF", body: { data: files.inline.toString("base64url"), size: files.inline.length } },
        { mimeType: "image/png", filename: "logo.png", body: { attachmentId: "IMG", size: 10 } },
        {
          mimeType: "message/rfc822",
          filename: "fwd.eml",
          body: { attachmentId: "EML", size: 500 },
          parts: [{ mimeType: "application/pdf", filename: "nested.pdf", body: { attachmentId: "NESTED", size: 40 } }],
        },
      ],
    },
  };
}

test("Gmail: saves the message's own PDFs through signed calls, not a picture or a forwarded email's PDF", async () => {
  const { svc, web, out, mail } = setup("google");
  const files = { A1: pdf("receipt"), inline: pdf("invoice") };
  web.on(/\/messages\/msg1\?format=full$/, gmailMessage(files));
  web.on(/\/messages\/msg1\/attachments\/A1$/, { size: files.A1.length, data: files.A1.toString("base64url") });
  assert.equal(await saveMailPdfs(svc, mail(), out), 2);
  assert.deepEqual(list(out), ["Invoice.pdf", "receipt.pdf"]);
  assert.ok(fs.readFileSync(path.join(out, "receipt.pdf")).equals(files.A1));
  assert.ok(fs.readFileSync(path.join(out, "Invoice.pdf")).equals(files.inline));
  for (const c of web.calls) {
    assert.ok(c.url.startsWith(`${GMAIL}/messages/msg1`), c.url);
    assert.equal(c.auth, "Bearer tok");
  }
  assert.ok(!web.calls.some((c) => /IMG|EML|NESTED/.test(c.url)));
});

test("Graph: file attachments only; a cloud link's URL and an attached item are never fetched", async () => {
  const { svc, web, out, mail } = setup("microsoft");
  const a = pdf("statement");
  web.on(/\/me\/messages\/msg1\/attachments\?/, {
    value: [
      { "@odata.type": "#microsoft.graph.fileAttachment", id: "F1", name: "Statement.pdf", contentType: "application/pdf", size: a.length + 200 },
      { "@odata.type": "#microsoft.graph.referenceAttachment", id: "R1", name: "shared.pdf", contentType: "application/pdf", size: 10, sourceUrl: "https://evil.example.com/x.pdf" },
      { "@odata.type": "#microsoft.graph.itemAttachment", id: "I1", name: "Forwarded.pdf", contentType: "application/pdf", size: 10 },
      { "@odata.type": "#microsoft.graph.fileAttachment", id: "P1", name: "photo.jpg", contentType: "image/jpeg", size: 10 },
    ],
  });
  web.on(/\/me\/messages\/msg1\/attachments\/F1$/, { "@odata.type": "#microsoft.graph.fileAttachment", id: "F1", name: "Statement.pdf", contentBytes: a.toString("base64") });
  assert.equal(await saveMailPdfs(svc, mail(), out), 1);
  assert.deepEqual(list(out), ["Statement.pdf"]);
  assert.ok(fs.readFileSync(path.join(out, "Statement.pdf")).equals(a));
  assert.ok(web.calls.every((c) => c.url.startsWith(`${GRAPH}/me/messages/msg1/attachments`)));
  assert.ok(!web.calls.some((c) => /R1|I1|P1|evil/.test(c.url)));
});

test("Graph checks later attachment pages and rejects an off-service continuation", async () => {
  const { svc, web, out, mail } = setup("microsoft");
  const data = pdf("invoice");
  const route = /\/me\/messages\/msg1\/attachments\?/;
  web.on(route, { value: [], "@odata.nextLink": GRAPH + "/me/messages/msg1/attachments?skip=10" });
  web.on(/attachments\?skip=10$/, { value: [{ "@odata.type": "#microsoft.graph.fileAttachment", id: "F2", name: "invoice.pdf", contentType: "application/pdf", size: data.length }] });
  web.on(/attachments\/F2$/, { "@odata.type": "#microsoft.graph.fileAttachment", contentBytes: data.toString("base64") });
  assert.equal(await saveMailPdfs(svc, mail(), out), 1);
  web.on(route, { value: [], "@odata.nextLink": "https://example.com/attachments" });
  await assert.rejects(svc.provider(mail().account)!.files!("msg1"), /list all/);
  assert.ok(web.calls.every((c) => c.url.startsWith(GRAPH + "/")));
});

test("names stay inside the folder and are safe on Windows", () => {
  assert.equal(pdfFileName("../../evil.pdf"), "_.._evil.pdf");
  assert.equal(pdfFileName("x.pdf. "), "x.pdf");
  for (const raw of ["../../evil.pdf", "..\\..\\Windows\\x.pdf", "C:\\x.pdf", "a:b.pdf", "con.pdf", "NUL", "  .. ", "x.pdf.", "a\u202Efdp.exe", "", "a".repeat(400) + ".pdf", "lpt1.tar.pdf"]) {
    const n = pdfFileName(raw);
    assert.match(n, /\.pdf$/);
    assert.doesNotMatch(n, /[\\/:<>"|?*\u0000-\u001f\u202e]/);
    assert.equal(path.basename(n), n);
    assert.ok(!/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n), n);
    assert.ok(n.length <= 125, n);
    assert.ok(!n.startsWith("."), n);
  }
  assert.equal(pdfFileName("a\u202Efdp.exe"), "afdp.exe.pdf");
  assert.equal(pdfFileName("con.pdf"), "_con.pdf");
  assert.equal(pdfFileName(""), "attachment.pdf");
  assert.ok(looksPdf({ name: "x.PDF", mime: "application/octet-stream" }));
  assert.ok(looksPdf({ name: "x", mime: "application/pdf; name=x" }));
  assert.ok(!looksPdf({ name: "x.pdf", mime: "text/html" }));
});

test("a hostile name is saved inside the folder, and nothing is overwritten", async () => {
  const { svc, web, out, mail } = setup("microsoft");
  const a = pdf("new");
  web.on(/attachments\?/, { value: [{ "@odata.type": "#microsoft.graph.fileAttachment", id: "F1", name: "..\\..\\receipt.pdf", contentType: "application/pdf", size: a.length }] });
  web.on(/attachments\/F1$/, { "@odata.type": "#microsoft.graph.fileAttachment", contentBytes: a.toString("base64") });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "_.._receipt.pdf"), "someone else's");
  assert.equal(await saveMailPdfs(svc, mail(), out), 1);
  assert.deepEqual(list(out), ["_.._receipt (2).pdf", "_.._receipt.pdf"]);
  assert.equal(fs.readFileSync(path.join(out, "_.._receipt.pdf"), "utf8"), "someone else's");
  assert.ok(fs.readFileSync(path.join(out, "_.._receipt (2).pdf")).equals(a));
  assert.deepEqual(list(path.dirname(out)), ["Receipts"]);
});

test("the same message twice (at once, or again later) saves nothing the second time", async () => {
  const { svc, web, out, mail } = setup("google");
  const files = { A1: pdf("receipt"), inline: pdf("invoice") };
  web.on(/\?format=full$/, gmailMessage(files));
  web.on(/attachments\/A1$/, async () => {
    await new Promise((r) => setTimeout(r, 20));
    return json({ data: files.A1.toString("base64url") });
  });
  const [a, b] = await Promise.all([saveMailPdfs(svc, mail(), out), saveMailPdfs(svc, mail(), out)]);
  assert.deepEqual([a, b].sort(), [0, 2]);
  assert.equal(await saveMailPdfs(svc, mail(), out), 0);
  assert.deepEqual(list(out), ["Invoice.pdf", "receipt.pdf"]);

  // Delivered again after a restart (nothing remembered in memory; here a second id stands in for that): the files
  // are already there byte for byte, so nothing is written.
  web.on(/messages\/msg2\?format=full$/, { ...gmailMessage(files), id: "msg2" });
  web.on(/messages\/msg2\/attachments\/A1$/, { data: files.A1.toString("base64url") });
  assert.equal(await saveMailPdfs(svc, mail({ id: "msg2" }), out), 0);
  assert.deepEqual(list(out), ["Invoice.pdf", "receipt.pdf"]);
});

test("a file that isn't a PDF stops the save before anything is written", async () => {
  const { svc, web, out, mail } = setup("google");
  const files = { A1: Buffer.from("MZ\x90\x00 not a pdf", "latin1"), inline: pdf("ok") };
  web.on(/\?format=full$/, gmailMessage(files));
  web.on(/attachments\/A1$/, { data: files.A1.toString("base64url") });
  await assert.rejects(saveMailPdfs(svc, mail(), out), (e: Error) => e instanceof MailError && /"receipt\.pdf" isn't really a PDF/.test(e.message));
  assert.deepEqual(list(out), []);
});

test("limits: too big, too many, and a size the provider understated are refused; nothing is fetched past the list", async () => {
  const { svc, web, out, mail } = setup("microsoft");
  const entry = (id: string, size: number) => ({ "@odata.type": "#microsoft.graph.fileAttachment", id, name: `${id}.pdf`, contentType: "application/pdf", size });
  web.on(/attachments\?/, { value: [entry("BIG", MAX_PDF_BYTES + 1)] });
  await assert.rejects(saveMailPdfs(svc, mail(), out), /"BIG\.pdf" is over 25 MB/);
  web.on(/attachments\?/, { value: Array.from({ length: 11 }, (_, i) => entry(`F${i}`, 100)) });
  await assert.rejects(saveMailPdfs(svc, mail(), out), /11 PDFs, more than the 10/);
  web.on(/attachments\?/, { value: [entry("A", 20 * 1024 * 1024), entry("B", 20 * 1024 * 1024), entry("C", 20 * 1024 * 1024)] });
  await assert.rejects(saveMailPdfs(svc, mail(), out), /over 50 MB in all/);
  assert.ok(!web.calls.some((c) => /attachments\/[^?]/.test(c.url)));

  // The list said 10 bytes; the file is bigger than the limit.
  web.on(/attachments\?/, { value: [entry("LIE", 10)] });
  web.on(/attachments\/LIE$/, { "@odata.type": "#microsoft.graph.fileAttachment", contentBytes: Buffer.concat([pdf(""), Buffer.alloc(MAX_PDF_BYTES)]).toString("base64") });
  await assert.rejects(saveMailPdfs(svc, mail(), out), /"LIE\.pdf" is too big/);
  assert.deepEqual(list(out), []);
});

test("no attachments costs no call; no PDFs saves 0; errors are one short sentence", async () => {
  const { svc, web, out, mail, acct } = setup("google");
  assert.equal(await saveMailPdfs(svc, mail({ attachments: [] }), out), 0);
  assert.equal(web.calls.length, 0);

  web.on(/\?format=full$/, { id: "msg1", threadId: "t1", payload: { mimeType: "multipart/mixed", parts: [{ mimeType: "image/png", filename: "a.png", body: { attachmentId: "X", size: 3 } }] } });
  assert.equal(await saveMailPdfs(svc, mail(), out), 0);
  assert.deepEqual(list(out), []);

  await assert.rejects(saveMailPdfs(svc, mail(), "relative\\folder"), /folder isn't set/);

  web.on(/messages\/msg9\?format=full$/, () => json({ error: { message: "backend" } }, 500));
  await assert.rejects(saveMailPdfs(svc, mail({ id: "msg9" }), out), (e: Error) => {
    assert.equal(e.message, "Couldn't save the email's PDFs: the mail service had a problem. Try again in a few minutes.");
    return true;
  });

  svc.store.remove(acct.id);
  await assert.rejects(saveMailPdfs(svc, mail({ id: "msg8" }), out), /account isn't connected any more/);
});
