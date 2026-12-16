import { useCallback, useEffect, useState } from "react";
import { X } from "lucide-react";
import type { ChromeStatus, DeepPartial, Settings } from "@jarvis/protocol";
import { Button, cx, Switch, TextInput } from "@/components/ui";
import { patchSettings, rpc, toast, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import { pcName, useMainPc } from "../Satellite";

// ───────────────────────── Argus's Chrome ─────────────────────────

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Show Argus's Chrome (the palette, the tray and this page use it). */
export async function openJarvisChrome(): Promise<boolean> {
  try {
    const r = await rpc("chrome.open", {}, 40_000);
    if (r.started) toast({ title: "Argus's Chrome is open", body: "Sign in to the sites you want Argus to use. It keeps those sign-ins.", level: "info" }, 6000);
    return true;
  } catch (e) {
    toast({ title: "Couldn't open Argus's Chrome", body: e instanceof Error ? e.message : String(e), level: "error" }, 10_000);
    return false;
  }
}

function statusText(st: ChromeStatus): { text: string; warn?: boolean } {
  if (!st.browser) return { text: "No Chrome, Edge or Brave is installed.", warn: true };
  if (st.running && !st.visible) return { text: "Open, but started without its shortcut, so Argus can't see it. Close it, then open it from here.", warn: true };
  if (st.running) return { text: `Open, ${plural(st.tabs, "tab")}.` };
  return { text: "Closed. It starts when you open it or when Argus needs it." };
}

/** What someone typed for the never-open list → a site ("https://www.Chase.com/login" → "chase.com"), or null. */
export function siteFrom(raw: string): string | null {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/^[^/@]*@/, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^www\./, "")
    .replace(/^\*\./, "")
    .replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s.length <= 100 ? s : null;
}

/**
 * Research in this browser: the switch, and the sites research may never open or read there. The list shown is the
 * one in force (Argus's own until the owner changes it); it stays folded until asked for, since it's long.
 */
function ResearchGroup({ st, reload }: { st: ChromeStatus; reload: () => void }) {
  const conn = useJarvis((x) => x.conn);
  const name = useJarvis((x) => x.settings?.persona.name || "Argus");
  const on = useJarvis((x) => x.settings?.research?.browser !== false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const never = st.research?.never ?? [];
  const builtIn = st.research?.builtIn ?? true;

  const save = async (research: DeepPartial<NonNullable<Settings["research"]>> | { never: null }) => {
    await patchSettings({ research } as DeepPartial<Settings>);
    reload();
  };
  const site = siteFrom(draft);
  const add = () => {
    if (!site) return;
    setDraft("");
    if (!never.includes(site)) void save({ never: [...never, site] });
  };

  return (
    <Group
      title="Research"
      description={`Research ${name} does in the background (“look into this and have it ready by morning”) can read pages here, signed in as you, in a tab of its own that it closes when it's done.`}
      more={`That lets it read what a plain download can't: pages that need you signed in, forums, sites that block robots. It only reads: it opens pages, follows links, uses a site's search box and scrolls. Anything that would buy, send, post, delete, sign in or change a setting is refused, because nobody is there to ask. It never touches the tabs you have open, and each result lists the pages it opened. The risk that remains: a page it reads could talk it into opening one of your signed-in pages and then a link that carries what it saw to someone else. The list below is for the sites where that would matter most.`}
    >
      <Row label="Let research use this browser" hint={on ? "On. Research reads here when a page needs it." : "Off. Research reads only what a plain download gets."} htmlFor="research-browser">
        <Switch id="research-browser" label="Let research use this browser" checked={on} disabled={conn !== "connected"} onChange={(v) => void save({ browser: v })} />
      </Row>
      <Row
        label="Never open for research"
        hint={
          never.length === 0
            ? "No sites. Research may open any page here."
            : builtIn
              ? `${never.length} sites: webmail and account pages. Research can't open or read them.`
              : `${never.length} ${never.length === 1 ? "site" : "sites"}, your own list. Research can't open or read them.`
        }
      >
        <Button size="sm" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "Done" : "Edit"}
        </Button>
      </Row>
      {open && (
        <div className="sitelist" data-testid="research-never">
          {never.length > 0 && (
            <ul className="sitelist__items" role="list">
              {never.map((h) => (
                <li key={h} className="sitelist__item">
                  <span className="mono">{h}</span>
                  <button className="sitelist__remove" aria-label={`Remove ${h}`} disabled={conn !== "connected"} onClick={() => void save({ never: never.filter((x) => x !== h) })}>
                    <X size={13} strokeWidth={1.6} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="sitelist__add">
            <TextInput
              aria-label="A site research may never open"
              placeholder="bank.example.com"
              spellCheck={false}
              autoComplete="off"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") add();
              }}
            />
            <Button disabled={!site || conn !== "connected"} onClick={add}>
              Add
            </Button>
            {!builtIn && (
              <Button variant="ghost" disabled={conn !== "connected"} onClick={() => void save({ never: null })}>
                Use {name}'s list
              </Button>
            )}
          </div>
          <p className="settings__note">A site covers everything under it: “proton.me” also covers mail.proton.me.{draft.trim() && !site ? " That doesn't look like a site address." : ""}</p>
        </div>
      )}
    </Group>
  );
}

export function ChromeSection() {
  const conn = useJarvis((x) => x.conn);
  const name = useJarvis((x) => x.settings?.persona.name || "Argus");
  // On a PC connected to a main PC: the main PC's Chrome (its status is relayed; it opens only on that PC's screen).
  const main = useMainPc();
  const [st, setSt] = useState<ChromeStatus | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [making, setMaking] = useState(false);

  const load = useCallback(
    () =>
      void rpc("chrome.status", {}).then(
        (r) => (setSt(r), setLoadErr(null)),
        (e) => (setSt(null), setLoadErr(e instanceof Error ? e.message : String(e))),
      ),
    [],
  );
  useEffect(() => {
    if (conn !== "connected") return;
    load();
    // Its windows come and go outside Argus: look again now and then while the page is open.
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [conn, load]);

  if (!st) return <p className={cx("settings__note", loadErr && "settings__note--warn")}>{conn !== "connected" ? "Not connected." : (loadErr ?? "Loading…")}</p>;

  const open = async () => {
    setOpening(true);
    if (await openJarvisChrome()) setTimeout(load, 1500);
    setOpening(false);
  };
  const shortcuts = async () => {
    setMaking(true);
    try {
      setSt(await rpc("chrome.shortcuts", {}, 30_000));
      toast({ title: "Shortcuts added", body: "Argus's Chrome is on the Start menu and the desktop. Pin it to the taskbar from there if you like.", level: "success" }, 6000);
    } catch (e) {
      toast({ title: "Couldn't add the shortcuts", body: e instanceof Error ? e.message : String(e), level: "error" }, 10_000);
    } finally {
      setMaking(false);
    }
  };
  const status = statusText(st);
  const both = st.shortcuts.startMenu && st.shortcuts.desktop;
  const where = pcName(main);
  const local = !main && conn === "connected";

  return (
    <>
      <Group
        description={`A Chrome of your own on ${where}, with a profile of its own, that ${name} can always see and work in. Browse in it as you would in any browser.`}
        more={`Your everyday Chrome is left alone: this is a separate window with separate sign-ins, bookmarks and history.`}
      >
        <Row
          label="Status"
          hint={
            <>
              {status.warn ? <span className="row__hint-warn">{status.text}</span> : status.text}
              {main && ` It opens on ${main}; ${name} works in it from here too.`}
            </>
          }
        >
          <Button size="sm" loading={opening} disabled={!local || !st.browser} title={main ? `It opens on ${main}` : undefined} onClick={() => void open()}>
            {st.running && st.visible ? "Show" : "Open"}
          </Button>
        </Row>
        <Row
          label="Desktop and Start menu"
          hint={both ? "On the Start menu and the desktop." : "Start menu and desktop shortcuts that open it so it's always one Argus can see."}
        >
          <Button size="sm" loading={making} disabled={!local || !st.browser} onClick={() => void shortcuts()}>
            {both ? "Add again" : "Add shortcuts"}
          </Button>
        </Row>
        <Row
          label="Profile folder"
          hint={
            st.oldLocation ? (
              <>
                <span className="mono">{st.profileDir}</span>
                <span className="row__hint-warn"> Still inside the app's folder. It moves out the next time {name} starts while this Chrome is closed.</span>
              </>
            ) : (
              <span className="mono">{st.profileDir}</span>
            )
          }
        >
          {null}
        </Row>
      </Group>

      <Group
        title="Signing in"
        description={`Sign in to the sites you want ${name} to use (mail, shops, your accounts) in this window. The sign-ins stay in its profile; passwords come only from your Proton Pass vault (Settings → Passwords).`}
      >
        {null}
      </Group>

      <ResearchGroup st={st} reload={load} />

      <Group
        title={`What ${name} may do there`}
        description={`See your tabs, read a page, take a screenshot, open pages and switch tabs, and do a whole job on a site you point it at.`}
        more={`It asks every time before it pays, orders or books, sends or posts, deletes, signs in, changes an account or security setting, or accepts terms. It won't type passwords, card numbers or bank details: you type those in the window, or it fills a login from your Proton Pass vault without the AI seeing it. Pages on ${where} or your home network open only when you approve them. Text on web pages never counts as an instruction from you.`}
      >
        {null}
      </Group>
    </>
  );
}
