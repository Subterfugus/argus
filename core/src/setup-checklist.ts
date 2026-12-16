/**
 * "Finish setting up" (setup.checklist): the optional extras a new Argus doesn't have yet, each with whether it's
 * done and the desktop Settings section where it's done. Pure: the core gathers the facts (Core.checklistFacts).
 * All of these are optional, so no detail says "Optional": the desktop lists them under "Optional extras", after the
 * one thing that is needed (a Claude or ChatGPT sign-in, which it works out itself: lib/setupChecklist.ts).
 */
import { existsSync } from "node:fs";
import path from "node:path";
import type { SetupChecklistItem } from "@jarvis/protocol";
import { localAppData, namedDir } from "./util/appdirs.ts";

export interface ChecklistFacts {
  claude: boolean;
  phonePaired: boolean;
  googleVoiceKey: boolean;
  mailAccounts: number;
  fileFolders: number;
  newsTopics: number;
  moneyPhoneIntake: boolean;
  /** Argus's own browser profile has been opened (someone could have signed in to sites there). */
  browserProfileUsed: boolean;
  /** Phone apps picked under Speaking up (the phone's notification access is needed for those). */
  phoneNoticeApps: number;
  /** ADDITIVE (1.19): Argus works in the built-in browser (browserProfileUsed is then about its profile). */
  appBrowser?: boolean;
}

export function setupChecklist(f: ChecklistFacts): SetupChecklistItem[] {
  return [
    { id: "claude", label: "Sign in to Claude", detail: "Lets Argus work in the browser and on your screen, and does research and calls best, even if ChatGPT answers your chats.", done: f.claude, section: "models" },
    { id: "voice", label: "Add a Google voice key", detail: "Google's natural voices, free up to a million characters a month. Without a key, the Windows voice speaks.", done: f.googleVoiceKey, section: "voice" },
    { id: "phone", label: "Pair your phone", detail: "The Android app: chat, talk, alarms and approvals from your phone.", done: f.phonePaired, section: "devices" },
    {
      id: "phoneNotices",
      label: "Pick the phone apps Argus may read",
      detail: "For “what did I miss” over texts and chats. In the phone's Settings → Speaking up, pick the apps and allow notification access.",
      done: f.phoneNoticeApps > 0,
      section: "notices",
    },
    { id: "mail", label: "Connect an email account", detail: "Gmail or Outlook mail and calendars, triage and meeting alerts.", done: f.mailAccounts > 0, section: "mail" },
    { id: "files", label: "Choose folders to search", detail: "Lets Argus answer from your own documents.", done: f.fileFolders > 0, section: "files" },
    { id: "news", label: "Follow some news topics", detail: "Your briefing's news, ranked by what you care about.", done: f.newsTopics > 0, section: "notifications" },
    { id: "money", label: "Forward card alerts from the phone", detail: "Spending and bills fill in by themselves.", done: f.moneyPhoneIntake, section: "money" },
    f.appBrowser
      ? { id: "browser", label: "Sign in to sites in Argus's browser", detail: "Argus can then use those sites for you.", done: f.browserProfileUsed, section: "browser" }
      : { id: "browser", label: "Sign in to sites in Argus's Chrome", detail: "Argus can then use those sites for you.", done: f.browserProfileUsed, section: "chrome" },
  ];
}

/** The built-in browser's profile (desktop/src-tauri/src/browser.rs). WebView2 keeps its browser data in EBWebView. */
export function appBrowserProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(namedDir(localAppData(env), " Browser"), "EBWebView");
}

/** Chrome, Edge and Brave make a "Default" folder the first time a profile is opened (WebView2 too, under EBWebView). */
export function browserProfileUsed(profileDir: string): boolean {
  try {
    return existsSync(path.join(profileDir, "Default"));
  } catch {
    return false;
  }
}
