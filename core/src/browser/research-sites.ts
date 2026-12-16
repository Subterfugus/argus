/**
 * Research's "never open" list (Settings → Argus's Chrome): sites a background research job may neither open nor
 * read in the owner's signed-in Chrome. Kept apart from the browser tools so settings.ts can clean the list without
 * loading them.
 */
import type { Settings } from "@jarvis/protocol";

/** Sites research never opens or reads unless the owner changes the list (Settings → Argus's Chrome): mail and account pages. */
export const RESEARCH_NEVER_DEFAULT = [
  "mail.google.com",
  "accounts.google.com",
  "myaccount.google.com",
  "outlook.live.com",
  "outlook.office.com",
  "outlook.office365.com",
  "login.live.com",
  "login.microsoftonline.com",
  "account.microsoft.com",
  "mail.proton.me",
  "account.proton.me",
  "pass.proton.me",
  "mail.yahoo.com",
  "login.yahoo.com",
  "icloud.com",
];

/** What the owner typed for the list ("https://Mail.Google.com/mail/u/0", "www.chase.com") → a host, or null. */
export function neverHost(raw: unknown): string | null {
  let s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^[^/@]*@/, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^www\./, "").replace(/^\*\./, "").replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s.length <= 100 ? s : null;
}

/** The list in force: the owner's (an empty one means none), else the defaults. */
export function researchNever(s: Pick<Settings, "research">): string[] {
  const own = s.research?.never;
  return Array.isArray(own) ? own : RESEARCH_NEVER_DEFAULT;
}

/** Why research may not open this address, or null. A listed site covers its subdomains too. */
export function researchRefuses(url: URL, never: string[]): string | null {
  // A trailing dot ("mail.google.com.") is the same site to DNS and to Chrome, so it's the same entry here.
  const host = url.hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  const hit = never.find((n) => host === n || host.endsWith(`.${n}`));
  return hit ? `${url.hostname} is on the user's "never open for research" list, so research can't open or read it. Don't try another way in; use other sources, and say so if the answer needed it.` : null;
}
