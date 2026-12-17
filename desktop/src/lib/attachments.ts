import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from "react";
import type { AttachmentUpload } from "@jarvis/protocol";
import { setDraft, toast, useJarvis } from "./store";

/** Same limits core enforces (protocol AttachmentUpload). */
export const MAX_FILES = 5;
export const MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_SIDE = 1568;
const THUMB_SIDE = 320;

const DOC_EXT = /\.(pdf|docx?|pptx?|xlsx?|csv|tsv|txt|md|markdown|json|xml|html?|ya?ml|log|ini|toml|rtf|[cm]?[jt]sx?|py|rs|go|java|kt|cs|cpp|c|h|hpp|rb|php|sh|ps1|sql|css|scss|svelte|vue)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

export interface PendingFile {
  key: string;
  name: string;
  mime: string;
  bytes: number;
  /** Object URL / data URL for image previews. */
  preview?: string;
  upload: Promise<AttachmentUpload>;
}

export function isImage(f: { name: string; mime: string }) {
  return /^image\/(png|jpe?g|gif|webp|bmp)$/i.test(f.mime) || IMAGE_EXT.test(f.name);
}

export function acceptable(f: File): string | null {
  if (f.size > MAX_BYTES) return `${f.name} is over 20 MB.`;
  if (isImage({ name: f.name, mime: f.type }) || DOC_EXT.test(f.name) || /^text\//.test(f.type)) return null;
  return `Argus can't read ${f.name}. Images, PDFs, Office files and text files work.`;
}

function readAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(r.error ?? new Error("Couldn't read the file."));
    r.onload = () => {
      const s = String(r.result);
      resolve(s.slice(s.indexOf(",") + 1));
    };
    r.readAsDataURL(blob);
  });
}

async function loadImage(file: Blob): Promise<ImageBitmap> {
  return createImageBitmap(file);
}

function draw(img: ImageBitmap, side: number, quality: number): string {
  const scale = Math.min(1, side / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  // Transparent PNGs become white rather than black in JPEG.
  g.fillStyle = "#fff";
  g.fillRect(0, 0, w, h);
  g.drawImage(img, 0, 0, w, h);
  return c.toDataURL("image/jpeg", quality);
}

/** Images: downscaled JPEG (≤1568 px) plus a ≤320 px thumbnail. Everything else: raw base64. */
export async function toUpload(file: File): Promise<AttachmentUpload> {
  const name = file.name || "pasted-image.png";
  if (isImage({ name, mime: file.type })) {
    const img = await loadImage(file);
    try {
      const full = draw(img, IMAGE_SIDE, 0.88);
      const thumb = draw(img, THUMB_SIDE, 0.8);
      return { name: name.replace(/\.(png|gif|webp|bmp)$/i, ".jpg"), mime: "image/jpeg", dataBase64: full.slice(full.indexOf(",") + 1), thumb };
    } finally {
      img.close();
    }
  }
  return { name, mime: file.type || guessMime(name), dataBase64: await readAsBase64(file) };
}

function guessMime(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    doc: "application/msword",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ppt: "application/vnd.ms-powerpoint",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xls: "application/vnd.ms-excel",
    csv: "text/csv",
    md: "text/markdown",
    json: "application/json",
  };
  return map[ext] ?? "text/plain";
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/**
 * Files dropped anywhere on a zone (the element `getZone` returns when the component mounts) go to
 * `onFiles`. Returns whether files are being dragged over it, for a "Drop to attach" veil.
 */
export function useFileDrop(getZone: () => Element | null | undefined, onFiles: (files: FileList) => void): boolean {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const latest = useRef({ getZone, onFiles });
  latest.current = { getZone, onFiles };
  useEffect(() => {
    const zone = latest.current.getZone();
    if (!zone) return;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const enter = (e: Event) => {
      if (!hasFiles(e as DragEvent)) return;
      e.preventDefault();
      depth.current++;
      setDragging(true);
    };
    const over = (e: Event) => {
      if (hasFiles(e as DragEvent)) e.preventDefault();
    };
    const leave = (e: Event) => {
      if (!hasFiles(e as DragEvent)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setDragging(false);
    };
    const drop = (e: Event) => {
      const d = e as DragEvent;
      if (!hasFiles(d)) return;
      e.preventDefault();
      depth.current = 0;
      setDragging(false);
      if (d.dataTransfer?.files.length) latest.current.onFiles(d.dataTransfer.files);
    };
    zone.addEventListener("dragenter", enter);
    zone.addEventListener("dragover", over);
    zone.addEventListener("dragleave", leave);
    zone.addEventListener("drop", drop);
    return () => {
      zone.removeEventListener("dragenter", enter);
      zone.removeEventListener("dragover", over);
      zone.removeEventListener("dragleave", leave);
      zone.removeEventListener("drop", drop);
    };
  }, []);
  return dragging;
}

/** onPaste for a text box: pasted files (a screenshot, copied files) are attached instead of pasted as text. */
export function pasteFiles(e: ClipboardEvent<HTMLElement>, add: (files: File[]) => void) {
  const pasted = Array.from(e.clipboardData?.files ?? []);
  if (!pasted.length) return;
  e.preventDefault();
  add(pasted);
}

const NO_FILES: PendingFile[] = [];

/** Resolve the exact files present at send time, even if the composer changes or unmounts. */
export async function collectUploads(files: PendingFile[]): Promise<AttachmentUpload[]> {
  const out: AttachmentUpload[] = [];
  for (const f of files) {
    try {
      out.push(await f.upload);
    } catch {
      throw new Error(`Couldn't read ${f.name}.`);
    }
  }
  return out;
}

/**
 * Pending attachments for a composer: add (paste, drop, picker), remove, collect uploads. With a draft key
 * they live in the store's drafts (Chats keeps them per conversation); without one, in this component.
 */
export function useAttachments(draftKey?: string) {
  const [local, setLocal] = useState<PendingFile[]>([]);
  const stored = useJarvis((s) => (draftKey ? s.drafts[draftKey]?.files : undefined));
  const files = draftKey ? (stored ?? NO_FILES) : local;
  const setFiles = useCallback(
    (fn: (cur: PendingFile[]) => PendingFile[]) => {
      if (draftKey) setDraft(draftKey, (d) => ({ ...d, files: fn(d.files) }));
      else setLocal(fn);
    },
    [draftKey],
  );

  // The files as last rendered, so add() can check room and warn outside the state updater (an updater
  // may run twice, which showed every warning twice).
  const current = useRef(files);
  current.current = files;

  const add = useCallback(
    (list: FileList | File[] | null | undefined) => {
      const incoming = Array.from(list ?? []);
      if (!incoming.length) return;
      const room = MAX_FILES - current.current.length;
      if (room <= 0) {
        toast({ title: `Up to ${MAX_FILES} files per message`, level: "warning" });
        return;
      }
      const next: PendingFile[] = [];
      for (const f of incoming) {
        const bad = acceptable(f);
        if (bad) {
          toast({ title: "File not added", body: bad, level: "warning" });
          continue;
        }
        if (next.length >= room) {
          toast({ title: `Up to ${MAX_FILES} files per message`, level: "warning" });
          break;
        }
        const name = f.name || "pasted-image.png";
        const upload = toUpload(f);
        upload.catch(() => {});
        next.push({
          key: `${name}-${f.size}-${Math.random().toString(36).slice(2, 8)}`,
          name,
          mime: f.type,
          bytes: f.size,
          preview: isImage({ name, mime: f.type }) ? URL.createObjectURL(f) : undefined,
          upload,
        });
      }
      if (next.length) setFiles((cur) => [...cur, ...next].slice(0, MAX_FILES));
    },
    [setFiles],
  );

  const remove = useCallback(
    (key: string) => {
      setFiles((cur) => {
        const f = cur.find((x) => x.key === key);
        if (f?.preview) URL.revokeObjectURL(f.preview);
        return cur.filter((x) => x.key !== key);
      });
    },
    [setFiles],
  );

  /** Remove these files (all of them when no keys are given), e.g. the ones a message just took. */
  const clear = useCallback(
    (keys?: string[]) => {
      setFiles((cur) => {
        const gone = keys ? cur.filter((f) => keys.includes(f.key)) : cur;
        for (const f of gone) if (f.preview) URL.revokeObjectURL(f.preview);
        return keys ? cur.filter((f) => !keys.includes(f.key)) : [];
      });
    },
    [setFiles],
  );

  /** Resolve every pending file to an upload; throws with a readable message if one failed. */
  const collect = useCallback(() => collectUploads(files), [files]);

  return { files, add, remove, clear, collect };
}
