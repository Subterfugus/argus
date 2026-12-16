/**
 * The two one-time warnings (the owner, 1.20: "just put a couple one time warnings"). Each is shown once on this PC
 * and never again, also to someone upgrading:
 *   - autonomy: by default a top model acts without asking on most things, files included (Settings → Autonomy);
 *   - pairing: the first time a phone or another PC is paired, whoever holds it can do what you can do here.
 * Remembered in localStorage per PC. The browser preview shows them only when asked (`?warn=autonomy|pairing`), so
 * the screenshot scripts, which start with an empty localStorage, aren't covered by them.
 */
import { useState } from "react";
import type { AutonomyMode, PairedDevice } from "@jarvis/protocol";
import { Button, Modal } from "@/components/ui";
import { isTauri } from "@/lib/native";
import { useJarvis } from "@/lib/store";
import { useNav } from "@/dashboard/Dashboard";

type WarningId = "autonomy" | "pairing";

const KEY: Record<WarningId, string> = { autonomy: "jarvis.warned.autonomy", pairing: "jarvis.warned.pairing" };
const FORCED = !isTauri ? new URLSearchParams(location.search).get("warn") : null;

function seen(id: WarningId): boolean {
  if (FORCED) return FORCED !== id;
  if (!isTauri) return true;
  try {
    return localStorage.getItem(KEY[id]) === "1";
  } catch {
    return true;
  }
}
function markSeen(id: WarningId) {
  try {
    localStorage.setItem(KEY[id], "1");
  } catch {
    /* shown again next time: better than never */
  }
}

/** The text of the autonomy warning, or null when the mode already asks first. */
export function autonomyWarning(mode: AutonomyMode): string | null {
  if (mode === "full")
    return "Argus is set to Never ask: it does everything without asking first, including running commands and changing or deleting your files. To have it ask first, change this in Settings → Autonomy.";
  if (mode === "auto")
    return "With a top model answering, such as Claude Opus, Argus does most things without asking first, including running commands and changing or deleting your files. To have it ask first, change this in Settings → Autonomy.";
  return null;
}

/** The text of the pairing warning for what is paired now, or null when no paired device can act as you. */
export function pairingWarning(devices: PairedDevice[], trustPhone: boolean, trustPcs: boolean): string | null {
  const phone = trustPhone && devices.some((d) => d.kind === "android");
  const pc = trustPcs && devices.some((d) => d.kind === "pc");
  if (phone && pc)
    return "Whoever has your unlocked phone can ask Argus for anything you can ask here, and whoever has your other PC can change Argus's settings here. You can switch both off in Settings → Autonomy, and revoke a lost phone or PC under Devices.";
  if (phone)
    return "Whoever has your unlocked phone can ask Argus for anything you can ask here, and it's done as if you'd asked at this PC. You can switch that off in Settings → Autonomy (Treat my phone like this PC), and revoke a lost phone under Devices.";
  if (pc)
    return "Whoever has your other PC unlocked can change all of Argus's settings here, including how often it asks first. You can switch that off in Settings → Autonomy (Let my other PCs change settings), and revoke a lost PC under Devices.";
  return null;
}

export function OneTimeWarnings() {
  const settings = useJarvis((s) => s.settings);
  const devices = useJarvis((s) => s.devices);
  const conn = useJarvis((s) => s.conn);
  const satellite = useJarvis((s) => s.satellite?.mode === "satellite");
  const [done, setDone] = useState<WarningId[]>([]);
  if (conn !== "connected" || !settings) return null;
  const open = (id: WarningId) => !done.includes(id) && !seen(id);
  const close = (id: WarningId) => {
    markSeen(id);
    setDone((d) => [...d, id]);
  };

  let id: WarningId | null = null;
  let title = "";
  let text: string | null = null;
  if (open("autonomy")) {
    text = autonomyWarning(FORCED === "autonomy" ? "auto" : settings.autonomy);
    if (text) [id, title] = ["autonomy", "Argus acts on its own"];
  }
  // One at a time: the pairing one waits until the first is closed. A PC connected to a main PC lists the main PC's
  // devices, which aren't this PC's to warn about.
  if (!id && open("pairing") && !satellite) {
    const list: PairedDevice[] =
      FORCED === "pairing" && !devices.length ? [{ id: "x", name: "Phone", kind: "android", appVersion: "", pairedAt: 0, online: true }] : devices;
    text = pairingWarning(list, settings.trustPhone !== false, settings.trustPcs !== false);
    if (text) [id, title] = ["pairing", "About your paired devices"];
  }
  if (!id || !text) return null;
  const which = id;
  return (
    <Modal
      open
      onClose={() => close(which)}
      title={title}
      width={460}
      footer={
        <>
          <Button
            variant="ghost"
            onClick={() => {
              close(which);
              useNav.getState().go("settings", "autonomy");
            }}
          >
            Change it
          </Button>
          <Button variant="primary" data-autofocus onClick={() => close(which)}>
            OK
          </Button>
        </>
      }
    >
      <p className="warn-once">{text}</p>
    </Modal>
  );
}
