import { openBrowserWindow } from "./appBrowser";
import { rpc, toast } from "./store";

/** Open Argus's browser (the rail, the palette, this page). */
export async function openJarvisBrowser(): Promise<void> {
  try {
    await openBrowserWindow();
  } catch (e) {
    toast({ title: "Couldn't open the browser", body: e instanceof Error ? e.message : String(e), level: "error" }, 10_000);
  }
}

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

/** Set by "Add a reminder" (Ctrl+K) just before Activity opens: Coming up starts with its form open. */
export let newReminderAsked = false;
export function requestNewReminder() {
  newReminderAsked = true;
  window.dispatchEvent(new Event("jarvis:new-reminder"));
}
export function clearReminderRequest() { newReminderAsked = false; }
