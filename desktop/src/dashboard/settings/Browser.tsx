import { useState } from "react";
import type { DeepPartial, Settings } from "@jarvis/protocol";
import { Button, Switch } from "@/components/ui";
import { patchSettings, toast, useJarvis } from "@/lib/store";
import { openBrowserWindow, useBrowsesElsewhere } from "@/lib/appBrowser";
import { Group, Row } from "./Settings";

// ───────────────────────── The built-in browser (1.19) ─────────────────────────

/** Open Argus's browser (the rail, the palette, this page). */
export async function openJarvisBrowser(): Promise<void> {
  try {
    await openBrowserWindow();
  } catch (e) {
    toast({ title: "Couldn't open the browser", body: e instanceof Error ? e.message : String(e), level: "error" }, 10_000);
  }
}

export function BrowserSection() {
  const conn = useJarvis((x) => x.conn);
  const name = useJarvis((x) => x.settings?.persona.name || "Argus");
  const on = useJarvis((x) => x.settings?.browser?.app !== false);
  // On a PC connected to a main PC: no browser here. Argus browses on the main PC, and the switch is that PC's
  // (the page says "Kept on <main>"), so it stays; Open and the profile folder go.
  const elsewhere = useBrowsesElsewhere();
  const main = useJarvis((x) => (x.satellite?.mode === "satellite" ? x.satellite.mainName || "your main PC" : null));
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    await openJarvisBrowser();
    setOpening(false);
  };
  if (elsewhere)
    return (
      <Group description={`${elsewhere} What you ask from this PC is done in that browser.`}>
        <Row label="Use the built-in browser" hint={on ? `On. ${name} works in the browser in the app on ${main}.` : `Off. ${name} works in Argus's Chrome on ${main} instead.`} htmlFor="app-browser">
          <Switch id="app-browser" label="Use the built-in browser" checked={on} disabled={conn !== "connected"} onChange={(v) => void patchSettings({ browser: { app: v } } as DeepPartial<Settings>)} />
        </Row>
      </Group>
    );
  return (
    <Group
      description={`A browser inside ${name} that you both use, on its own page of this window. ${name} works in its tabs from the inside, even while you're on another page or this window is closed, so it never moves your mouse, types on your keyboard or pulls a window to the front, and you can keep using your PC meanwhile.`}
      more={`When ${name} is working in a tab, a line under the address bar says so, with Take over: press it and ${name} stops at once and leaves the tab to you, until you press Hand back or ask again. It has its own sign-ins (your Brave or Chrome is left alone): sign in to the sites you want ${name} to use, in this browser. Some sites, Google's sign-in among them, may refuse an app's built-in browser; for those, switch this off and ${name} uses Argus's Chrome instead.`}
    >
      <Row label="Use the built-in browser" hint={on ? `On. ${name} works in the browser in this app.` : `Off. ${name} works in Argus's Chrome instead.`} htmlFor="app-browser">
        <Switch id="app-browser" label="Use the built-in browser" checked={on} disabled={conn !== "connected"} onChange={(v) => void patchSettings({ browser: { app: v } } as DeepPartial<Settings>)} />
      </Row>
      <Row label="Browser page" hint="Opens in this window, under Conversations on the left.">
        <Button size="sm" loading={opening} disabled={!on} onClick={() => void open()}>
          Open
        </Button>
      </Row>
      {/* Nothing reports the real folder yet: a PC set up before the rename keeps "Jarvis Browser" (core util/appdirs.ts,
          src-tauri config.rs named_dir), so both are named. */}
      <Row
        label="Profile folder"
        hint={
          <>
            <span className="mono">%LOCALAPPDATA%\Argus Browser</span>, or <span className="mono">Jarvis Browser</span> on a PC that had Argus before it was renamed.
          </>
        }
      >
        {null}
      </Row>
    </Group>
  );
}
