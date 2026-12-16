import { useCallback, useEffect, useState } from "react";
import { BookOpen, FileSearch, FolderOpen, FolderX, Plus, RefreshCw, Trash2, X } from "lucide-react";
import type { FileIndexStatus, StudyDeckInfo } from "@jarvis/protocol";
import { Button, IconButton, Switch, TextInput, cx } from "@/components/ui";
import { formatBytes, relativeTime } from "@/lib/format";
import { onCoreEvent, rpc, rpcSafe, toast, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import { pcName, useMainPc } from "../Satellite";

// ───────────────────────── My files (the local file index) ─────────────────────────

const lastPart = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const n = (x: number) => x.toLocaleString();

function stateText(s: FileIndexStatus): string {
  switch (s.state) {
    case "off":
      return "Off: no folders picked";
    case "scanning":
      return "Looking for changes…";
    case "indexing":
      return s.queued ? `Reading ${n(s.queued)} file${s.queued === 1 ? "" : "s"}…` : s.embedded < s.chunks ? `Working out meanings, ${n(s.chunks - s.embedded)} passages to go…` : "Reading…";
    case "waiting":
      return "Paused while you use Argus";
    default:
      return "Up to date";
  }
}

export function MyFilesSection() {
  const conn = useJarvis((x) => x.conn);
  const name = useJarvis((x) => x.settings?.persona.name || "Argus");
  // On a PC connected to a main PC: the main PC's folders and index (relayed).
  const main = useMainPc();
  const [st, setSt] = useState<FileIndexStatus | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [folder, setFolder] = useState("");
  const [exclude, setExclude] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () =>
      void rpc("files.status", {}).then(
        (r) => (setSt(r), setLoadErr(null)),
        (e) => (setSt(null), setLoadErr(e instanceof Error ? e.message : String(e))),
      ),
    [],
  );
  useEffect(() => {
    if (conn === "connected") load();
  }, [conn, load]);
  useEffect(() => onCoreEvent((e) => e.ev === "files.status" && setSt(e.data)), []);

  if (!st) return <p className={cx("settings__note", loadErr && "settings__note--warn")}>{conn !== "connected" ? "Not connected." : (loadErr ?? "Loading…")}</p>;

  const save = async (patch: { folders?: string[]; exclude?: string[]; includeCode?: boolean }, fail: string) => {
    setBusy(true);
    try {
      setSt(await rpc("files.setConfig", patch));
      return true;
    } catch (e) {
      toast({ title: fail, body: e instanceof Error ? e.message : String(e), level: "error" });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const folders = st.folders.map((f) => f.path);
  const addFolder = async (p: string) => {
    const v = p.trim();
    if (!v) return;
    if (await save({ folders: [...folders, v] }, "Couldn't add that folder")) setFolder("");
  };
  const addExclude = async () => {
    const v = exclude.trim();
    if (!v) return;
    if (await save({ exclude: [...st.exclude, v] }, "Couldn't add that")) setExclude("");
  };
  const meaning = st.chunks === 0 ? null : st.keywordOnly ? "Keyword only for now: the local embedding model is off or busy. Turn on Ollama helpers in Models." : st.embedded < st.chunks ? `${Math.round((st.embedded / st.chunks) * 100)}% ready` : "Ready";

  return (
    <>
      <Group
        title="Folders"
        description={`${name} reads these folders on ${pcName(main)} so it can answer from your own documents and notes, and tell you which file and page an answer came from. Nothing is uploaded.`}
        more={`It reads only while you aren't using ${name}.`}
      >
        {st.folders.length === 0 ? (
          <p className="settings__note">No folders yet.</p>
        ) : (
          <ul className="feed-list" role="list">
            {st.folders.map((f) => (
              <li key={f.path} className="feed">
                {f.exists ? <FolderOpen size={16} className="feed__icon" /> : <FolderX size={16} className="feed__icon is-bad" />}
                <div className="feed__main">
                  <div className="feed__name">{lastPart(f.path)}</div>
                  <div className="feed__meta">
                    <span>{f.path}</span>
                    {f.exists ? <span>{n(f.files)} files</span> : <span className="feed__error">Not found</span>}
                  </div>
                </div>
                <IconButton size="sm" label={`Stop reading ${lastPart(f.path)}`} icon={<Trash2 size={14} />} disabled={busy} onClick={() => void save({ folders: folders.filter((x) => x !== f.path) }, "Couldn't remove it")} />
              </li>
            ))}
          </ul>
        )}
        {st.suggested.map((p) => (
          <Row key={p} label={lastPart(p)} hint={p}>
            <Button size="sm" disabled={busy || conn !== "connected"} onClick={() => void addFolder(p)}>
              <Plus size={14} /> Add
            </Button>
          </Row>
        ))}
        <Row label="Another folder" hint={`Paste its path${main ? ` on ${main}` : ""}, e.g. D:\\Notes`} htmlFor="files-add">
          <div className="inline-field">
            <TextInput
              id="files-add"
              className="wide-input"
              placeholder="C:\Users\you\Notes"
              spellCheck={false}
              autoComplete="off"
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void addFolder(folder)}
            />
            <Button variant="primary" loading={busy} disabled={!folder.trim() || conn !== "connected"} onClick={() => void addFolder(folder)}>
              Add
            </Button>
          </div>
        </Row>
      </Group>

      <Group
        title="Index"
        description={`PDF, Word, PowerPoint, Excel, text and Markdown files${st.ocr ? ", and the words in pictures and scanned PDFs (read by Windows' own text recognition, on this PC)" : ""}.`}
        more="Changes are picked up as you save them."
      >
        <Row label={stateText(st)} hint={st.current ? lastPart(st.current) : st.lastScanAt ? `Last checked ${relativeTime(st.lastScanAt)}` : undefined}>
          <Button size="sm" disabled={busy || st.state === "off" || st.state === "scanning"} onClick={() => void rpcSafe("files.rescan", {}, "Couldn't start a scan").then((r) => r && setSt(r))}>
            <RefreshCw size={14} /> Scan now
          </Button>
        </Row>
        <dl className="kv">
          <dt>Files</dt>
          <dd className="num">{n(st.files)}</dd>
          <dt>Passages</dt>
          <dd className="num">{n(st.chunks)}</dd>
          {meaning && (
            <>
              <dt>Search by meaning</dt>
              <dd className={cx(st.keywordOnly && "kv__warn")}>{meaning}</dd>
            </>
          )}
          {st.failed > 0 && (
            <>
              <dt>Couldn't read</dt>
              <dd className="num">{n(st.failed)} (damaged, password-protected or scanned without text)</dd>
            </>
          )}
          {!!st.onlineOnly && (
            <>
              <dt>Online only</dt>
              <dd>
                <span className="num">{n(st.onlineOnly)}</span> in OneDrive, left alone: reading them would download them
              </dd>
            </>
          )}
          <dt>On disk</dt>
          <dd className="num">{formatBytes(st.bytes)}</dd>
        </dl>
        {st.error && <p className="settings__note settings__note--warn">{st.error}</p>}
      </Group>

      <Group title="Leave out" description="Folder names (Archive), paths inside a folder (Work\Old) or file types (*.csv)." more="node_modules, .git, app data and hidden folders are always skipped, and so are files over 40 MB.">
        {st.exclude.length > 0 && (
          <ul className="feed-list" role="list">
            {st.exclude.map((x) => (
              <li key={x} className="feed">
                <FileSearch size={16} className="feed__icon" />
                <div className="feed__main">
                  <div className="feed__name">{x}</div>
                </div>
                <IconButton size="sm" label={`Stop leaving out ${x}`} icon={<X size={14} />} disabled={busy} onClick={() => void save({ exclude: st.exclude.filter((e) => e !== x) }, "Couldn't change that")} />
              </li>
            ))}
          </ul>
        )}
        <Row label="Leave out" htmlFor="files-exclude">
          <div className="inline-field">
            <TextInput id="files-exclude" placeholder="Archive" spellCheck={false} autoComplete="off" value={exclude} onChange={(e) => setExclude(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void addExclude()} />
            <Button disabled={!exclude.trim() || busy || conn !== "connected"} onClick={() => void addExclude()}>
              Add
            </Button>
          </div>
        </Row>
        <Row label="Include code projects" hint="Folders with a .git in them, below a folder you picked. Left out, their READMEs and notes stay out of answers." htmlFor="files-code">
          <Switch id="files-code" label="Include code projects" checked={!!st.includeCode} disabled={busy || conn !== "connected"} onChange={(v) => void save({ includeCode: v }, "Couldn't change that")} />
        </Row>
      </Group>
    </>
  );
}

// ───────────────────────── Study decks ─────────────────────────

function dueText(d: StudyDeckInfo): string {
  if (d.due) return `${d.due} due now`;
  if (!d.nextDue) return "nothing scheduled";
  const days = Math.round((d.nextDue - Date.now()) / 86_400_000);
  return days <= 0 ? "next review later today" : days === 1 ? "next review tomorrow" : `next review in ${days} days`;
}

export function StudySection() {
  const conn = useJarvis((x) => x.conn);
  const name = useJarvis((x) => x.settings?.persona.name || "Argus");
  const [decks, setDecks] = useState<StudyDeckInfo[] | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);

  useEffect(() => {
    if (conn === "connected") void rpc("study.decks", {}).then(setDecks, () => setDecks([]));
  }, [conn]);
  useEffect(() => onCoreEvent((e) => e.ev === "study.decks" && setDecks(e.data)), []);

  const remove = async (d: StudyDeckInfo) => {
    const r = await rpcSafe("study.deleteDeck", { id: d.id }, "Couldn't delete that deck");
    setConfirm(null);
    if (r) setDecks((cur) => (cur ?? []).filter((x) => x.id !== d.id));
  };

  return (
    <Group
      title="Study decks"
      description={`Ask ${name} to quiz you (“quiz me for 10 minutes on Spanish verbs”, “make flashcards from my biology notes”).`}
      more={`It explains, asks, marks your answers and brings each card back just before you'd forget it. Due cards are in your briefing.`}
    >
      {decks == null ? null : decks.length === 0 ? (
        <p className="settings__note">No decks yet.</p>
      ) : (
        <ul className="feed-list" role="list">
          {decks.map((d) => (
            <li key={d.id} className="feed">
              <BookOpen size={16} className="feed__icon" />
              <div className="feed__main">
                <div className="feed__name">{d.name}</div>
                <div className="feed__meta">
                  <span>
                    {d.cards} cards, {d.learned} learned
                  </span>
                  <span>{dueText(d)}</span>
                  {d.source !== "topic" && <span>{d.source}</span>}
                  {d.lastStudiedAt && <span>studied {relativeTime(d.lastStudiedAt)}</span>}
                </div>
              </div>
              {confirm === d.id ? (
                <div className="inline-field">
                  <Button size="sm" variant="danger" onClick={() => void remove(d)}>
                    Delete
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
                    Keep
                  </Button>
                </div>
              ) : (
                <IconButton size="sm" label={`Delete ${d.name}`} icon={<Trash2 size={14} />} onClick={() => setConfirm(d.id)} />
              )}
            </li>
          ))}
        </ul>
      )}
    </Group>
  );
}
