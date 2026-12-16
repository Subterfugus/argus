/**
 * Admin drafts: fill a PDF form's fields (AcroForm, pdf-lib) from "my details" and the values given, or write a
 * routine letter. The output is always a new draft file for the user to review; nothing is submitted or sent.
 */
import fs from "node:fs";
import path from "node:path";
import { profileValueFor, refusedValue } from "./profile.ts";

export interface FormField {
  name: string;
  type: "text" | "checkbox" | "dropdown" | "radio" | "other";
  value?: string;
  options?: string[];
}

const uniquePath = (dir: string, base: string, ext: string) => {
  fs.mkdirSync(dir, { recursive: true });
  let f = path.join(dir, `${base}${ext}`);
  for (let i = 2; fs.existsSync(f) && i < 200; i++) f = path.join(dir, `${base} (${i})${ext}`);
  return f;
};
const safeName = (s: string) => s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Draft";

/** The fields of a PDF form (empty when it has none). */
export async function listFields(pdf: Uint8Array): Promise<FormField[]> {
  const { PDFDocument, PDFTextField, PDFCheckBox, PDFDropdown, PDFRadioGroup } = await import("pdf-lib");
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
  return doc
    .getForm()
    .getFields()
    .map((f): FormField => {
      const name = f.getName();
      if (f instanceof PDFTextField) return { name, type: "text", ...(f.getText() ? { value: f.getText()! } : {}) };
      if (f instanceof PDFCheckBox) return { name, type: "checkbox", value: f.isChecked() ? "yes" : "no" };
      if (f instanceof PDFDropdown) return { name, type: "dropdown", options: f.getOptions(), ...(f.getSelected()[0] ? { value: f.getSelected()[0] } : {}) };
      if (f instanceof PDFRadioGroup) return { name, type: "radio", options: f.getOptions(), ...(f.getSelected() ? { value: f.getSelected()! } : {}) };
      return { name, type: "other" };
    });
}

export interface FillResult {
  path: string;
  filled: { name: string; from: "given" | "profile" }[];
  empty: string[];
}

/**
 * Fill a copy of the form: `values` (by field name, matched loosely) first, then the profile. Fields stay editable
 * (not flattened) so the user can correct the draft. Card and account numbers are never written.
 */
export async function fillForm(pdf: Uint8Array, o: { values?: Record<string, string>; profile: { key: string; value: string }[]; outDir: string; baseName: string }): Promise<FillResult> {
  const { PDFDocument, PDFTextField, PDFCheckBox, PDFDropdown, PDFRadioGroup } = await import("pdf-lib");
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
  const form = doc.getForm();
  const fields = form.getFields();
  if (!fields.length) throw new Error("That PDF has no fillable fields. I can draft a letter instead.");
  const given = Object.entries(o.values ?? {});
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const filled: FillResult["filled"] = [];
  const empty: string[] = [];
  for (const f of fields) {
    const name = f.getName();
    const g = given.find(([k]) => norm(k) === norm(name)) ?? given.find(([k]) => norm(k).length >= 3 && (norm(name).includes(norm(k)) || norm(k).includes(norm(name))));
    const fromProfile = g ? undefined : profileValueFor(name, o.profile);
    const v = g?.[1] ?? fromProfile;
    if (v === undefined || v === "" || refusedValue(String(v))) {
      empty.push(name);
      continue;
    }
    try {
      if (f instanceof PDFTextField) f.setText(String(v));
      else if (f instanceof PDFCheckBox) /^(yes|y|true|x|on|1|checked)$/i.test(String(v).trim()) ? f.check() : f.uncheck();
      else if (f instanceof PDFDropdown) {
        const opt = f.getOptions().find((x) => norm(x) === norm(String(v)));
        if (!opt) {
          empty.push(name);
          continue;
        }
        f.select(opt);
      } else if (f instanceof PDFRadioGroup) {
        const opt = f.getOptions().find((x) => norm(x) === norm(String(v)));
        if (!opt) {
          empty.push(name);
          continue;
        }
        f.select(opt);
      } else {
        empty.push(name);
        continue;
      }
      filled.push({ name, from: g ? "given" : "profile" });
    } catch {
      empty.push(name);
    }
  }
  const out = uniquePath(o.outDir, `${safeName(o.baseName)} (draft)`, ".pdf");
  fs.writeFileSync(out, await doc.save(), { flag: "wx" });
  return { path: out, filled, empty };
}

/** WinAnsi-safe text for the PDF's standard font (curly quotes and dashes become plain ones). */
const ansi = (s: string) =>
  s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/[^\x20-\x7e\n -ÿ]/g, "");

export interface LetterInput {
  /** The user's details (name, address…) for the sender block. */
  profile: { key: string; value: string }[];
  to?: string;
  subject?: string;
  body: string;
  date: Date;
  outDir: string;
  /** File name stem, e.g. "Letter to Example Water". */
  title: string;
}

/** A letter as plain text (editable) and PDF (printable), both drafts. */
export async function draftLetter(l: LetterInput): Promise<{ text: string; txtPath: string; pdfPath: string }> {
  const get = (k: string) => profileValueFor(k, l.profile);
  const sender = [get("name"), get("address"), [get("city"), get("postcode")].filter(Boolean).join(" "), get("phone"), get("email")].filter(Boolean) as string[];
  const dateLine = l.date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const body = l.body.replace(/\r\n/g, "\n").trim();
  const signed = /\n(sincerely|regards|best|thanks|yours)[^\n]*,?\s*\n/i.test(`\n${body.slice(-200)}\n`);
  const parts = [sender.join("\n"), dateLine, l.to?.trim() ?? "", l.subject ? `Re: ${l.subject.trim()}` : "", body, signed ? "" : `Sincerely,\n\n${get("name") ?? ""}`].filter((p) => p !== "");
  const text = parts.join("\n\n") + "\n";
  const base = `${safeName(l.title)} (draft)`;
  const txtPath = uniquePath(l.outDir, base, ".txt");
  fs.writeFileSync(txtPath, text, { flag: "wx" });

  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const size = 11.5;
  const lineH = size * 1.4;
  const margin = 72;
  let page = doc.addPage([612, 792]);
  let y = 792 - margin;
  const maxW = 612 - margin * 2;
  for (const para of ansi(text).split("\n")) {
    const wordsIn = para.split(/\s+/).filter(Boolean);
    let line = "";
    const flush = () => {
      if (y < margin) {
        page = doc.addPage([612, 792]);
        y = 792 - margin;
      }
      page.drawText(line, { x: margin, y, size, font });
      y -= lineH;
      line = "";
    };
    if (!wordsIn.length) {
      y -= lineH * 0.6;
      continue;
    }
    for (const w of wordsIn) {
      const next = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(next, size) > maxW && line) {
        flush();
        line = w;
      } else line = next;
    }
    if (line) flush();
  }
  const pdfPath = uniquePath(l.outDir, base, ".pdf");
  fs.writeFileSync(pdfPath, await doc.save(), { flag: "wx" });
  return { text, txtPath, pdfPath };
}
