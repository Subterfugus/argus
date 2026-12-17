/**
 * Save the PDF attachments of one new email into a fixed folder (an automation's action; the caller decides when, asks
 * first and keeps the history). Only files attached to that message itself are saved, fetched through the account's own
 * signed Gmail / Graph calls: never an attached email's parts, an Outlook cloud link or any other URL.
 *
 * Rules: at most MAX_PDFS files, each at most MAX_PDF_BYTES, MAX_TOTAL_BYTES in all (checked on the sizes the provider
 * states before anything is fetched, and again on the bytes); every file must start with "%PDF-"; names are cut to a
 * plain file name inside the folder; nothing is ever overwritten (a different file with the same name gets " (2)");
 * a file that is already there byte for byte is not saved again, and the same message delivered twice (at once, or
 * again later in this process) saves nothing the second time. Errors are a MailError with a short sentence.
 */
import fs from "node:fs";
import path from "node:path";
import type { NewMail, MailService } from "./index.ts";
import { MailError, type AttachmentFile } from "./types.ts";

export const MAX_PDFS = 10;
export const MAX_PDF_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** " (2)" … " (MAX_SAME_NAME)" before giving up on a name. */
const MAX_SAME_NAME = 50;
const MAX_NAME_CHARS = 120;
const DONE_MAX = 1000;

const PDF_MIME = new Set(["application/pdf", "application/x-pdf", "application/acrobat", "applications/vnd.pdf", "text/pdf"]);
/** Types a PDF is often sent as; the file's own first bytes decide. */
const VAGUE_MIME = new Set(["", "application/octet-stream", "binary/octet-stream", "application/download", "application/force-download", "application/x-download", "application/unknown"]);

/** Looks like a PDF by its type or its name. Its bytes are checked once fetched. */
export function looksPdf(f: { name: string; mime: string }): boolean {
  const mime = f.mime.toLowerCase().split(";")[0].trim();
  if (PDF_MIME.has(mime)) return true;
  return VAGUE_MIME.has(mime) && /\.pdf$/i.test(f.name.trim());
}

export const isPdf = (b: Buffer): boolean => b.length >= 5 && b.subarray(0, 5).toString("latin1") === "%PDF-";

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;

/** A plain file name ending ".pdf", safe on Windows, with no folder in it. */
export function pdfFileName(raw: string): string {
  let n = String(raw ?? "")
    .normalize("NFC")
    // Control and bidi characters (a right-to-left override can make "fdp.exe" read as "exe.pdf").
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, "")
    .replace(/[\\/]/g, "_")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  n = n.replace(/[. ]+$/g, "").replace(/\.pdf$/i, "").replace(/[. ]+$/g, "").replace(/^[. ]+/g, "");
  if (Array.from(n).length > MAX_NAME_CHARS) n = Array.from(n).slice(0, MAX_NAME_CHARS).join("").replace(/[. ]+$/g, "");
  if (!n || RESERVED.test(n) || RESERVED.test(n.split(".")[0])) n = n ? `_${n}` : "attachment";
  return `${n}.pdf`;
}

/** The path of `name` inside `dir`, refusing anything that would land elsewhere. */
function inside(dir: string, name: string): string {
  const full = path.resolve(dir, name);
  const rel = path.relative(dir, full);
  if (!rel || rel !== name || rel.includes(path.sep) || rel.includes("/") || path.isAbsolute(rel)) throw new MailError("An attachment's name wasn't usable.");
  return full;
}

const sameName = (name: string, n: number) => (n === 1 ? name : `${name.slice(0, -4)} (${n}).pdf`);

async function sameBytes(file: string, data: Buffer): Promise<boolean> {
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size !== data.length) return false;
    return (await fs.promises.readFile(file)).equals(data);
  } catch {
    return false;
  }
}

/** Write `data` as `name` (or "name (N).pdf") in `dir` without ever replacing a file. Null = already there. */
async function writeNew(dir: string, name: string, data: Buffer): Promise<string | null> {
  for (let n = 1; n <= MAX_SAME_NAME; n++) {
    const file = inside(dir, sameName(name, n));
    if (await sameBytes(file, data)) return null;
    let h: fs.promises.FileHandle;
    try {
      h = await fs.promises.open(file, "wx");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
    try {
      await h.writeFile(data);
      await h.sync();
      await h.close();
    } catch (e) {
      await h.close().catch(() => {});
      await fs.promises.rm(file, { force: true }).catch(() => {});
      throw e;
    }
    return file;
  }
  throw new MailError(`There are already too many files called "${name}" in the folder.`);
}

/** One save per folder at a time, so two deliveries can't race for a name. */
const folderLocks = new Map<string, Promise<unknown>>();
/** Messages whose PDFs were saved in this process (account, message, folder). */
const done = new Set<string>();

function locked<T>(key: string, f: () => Promise<T>): Promise<T> {
  const prev = folderLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(f);
  const tail = run.catch(() => {});
  folderLocks.set(key, tail);
  void tail.then(() => {
    if (folderLocks.get(key) === tail) folderLocks.delete(key);
  });
  return run;
}

const short = (e: unknown): string => {
  if (e instanceof MailError) return e.message.replace(/[.\s]+$/, "").replace(/^(The|That|This|There|Couldn't|Some|It)\b/, (w) => w.toLowerCase());
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ENOSPC") return "the disk is full";
  if (code === "EACCES" || code === "EPERM") return "Argus isn't allowed to write to that folder";
  if (code === "ENAMETOOLONG") return "the folder's path is too long";
  return "the folder couldn't be written to";
};

/**
 * Save the PDFs attached to `mail` into `directory` (absolute; made if missing). Returns how many files were written
 * (0 when there are none, or they're all there already). Throws a MailError with one short sentence.
 */
export async function saveMailPdfs(svc: MailService, mail: NewMail, directory: string): Promise<number> {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) throw new MailError("Couldn't save the PDFs: the folder isn't set.");
  const dir = path.resolve(directory);
  // The message's metadata already says whether anything could be a PDF: no call when nothing could.
  if (!mail.attachments?.length) return 0;
  const key = `${dir.toLowerCase()}\u0000${mail.account}\u0000${mail.id}`;
  if (done.has(key)) return 0;
  return locked(dir.toLowerCase(), async () => {
    if (done.has(key)) return 0;
    try {
      const n = await save(svc, mail, dir);
      done.add(key);
      if (done.size > DONE_MAX) done.delete(done.values().next().value!);
      return n;
    } catch (e) {
      throw new MailError(`Couldn't save the email's PDFs: ${short(e)}.`, e instanceof MailError ? e.status : 0);
    }
  });
}

async function save(svc: MailService, mail: NewMail, dir: string): Promise<number> {
  const acct = svc.store.get(mail.account);
  if (!acct || acct.provider !== mail.provider) throw new MailError("that email's account isn't connected any more");
  const p = svc.provider(acct.id);
  if (!p?.files || !p.fileBytes) throw new MailError("this account can't fetch attachments");

  const pdfs: AttachmentFile[] = (await p.files(mail.id)).filter(looksPdf);
  if (!pdfs.length) return 0;
  if (pdfs.length > MAX_PDFS) throw new MailError(`it has ${pdfs.length} PDFs, more than the ${MAX_PDFS} Argus saves at once`);
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
  for (const f of pdfs) if (f.size > MAX_PDF_BYTES) throw new MailError(`"${pdfFileName(f.name)}" is over ${mb(MAX_PDF_BYTES)}`);
  if (pdfs.reduce((s, f) => s + f.size, 0) > MAX_TOTAL_BYTES) throw new MailError(`its PDFs are over ${mb(MAX_TOTAL_BYTES)} in all`);

  // Fetch and check every file before writing any, so a bad one leaves the folder as it was.
  const files: { name: string; data: Buffer }[] = [];
  let total = 0;
  for (const f of pdfs) {
    const data = await p.fileBytes(mail.id, f, MAX_PDF_BYTES);
    if (data.length > MAX_PDF_BYTES) throw new MailError(`"${pdfFileName(f.name)}" is over ${mb(MAX_PDF_BYTES)}`);
    total += data.length;
    if (total > MAX_TOTAL_BYTES) throw new MailError(`its PDFs are over ${mb(MAX_TOTAL_BYTES)} in all`);
    if (!isPdf(data)) throw new MailError(`"${pdfFileName(f.name)}" isn't really a PDF, so nothing was saved`);
    files.push({ name: pdfFileName(f.name), data });
  }

  await fs.promises.mkdir(dir, { recursive: true });
  if (!(await fs.promises.stat(dir)).isDirectory()) throw new MailError("the folder isn't a folder");
  let saved = 0;
  for (const f of files) {
    // The same file twice in one email is saved once.
    if (files.indexOf(f) !== files.findIndex((g) => g.name === f.name && g.data.equals(f.data))) continue;
    if (await writeNew(dir, f.name, f.data)) saved++;
  }
  return saved;
}
