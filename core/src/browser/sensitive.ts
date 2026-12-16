/**
 * Which steps in Argus's Chrome need the user's OK first, and which it must never do. Since 1.14 it is the owner's
 * own signed-in browser (mail, shops, bank, social accounts), so the list covers what acts under their accounts.
 *
 * Asked every time (whatever the autonomy mode, never remembered):
 *  • anything that deletes, removes, discards or cancels something (an order, a subscription, an account), or
 *    unsubscribes;
 *  • anything that looks like it pays, orders, books, bids, donates or transfers money;
 *  • sending, posting, replying, forwarding, sharing or commenting (also pressing Enter in a message box), and
 *    answering an invitation;
 *  • public actions under the owner's account: like, follow, repost, join, block, report;
 *  • signing in (with credentials already in the form, or a stored account) and giving an app access to an account;
 *  • changing account or security settings: password, email, phone, two-step sign-in, passkeys, devices, sign-out
 *    everywhere, and any save, switch or choice on an account / settings / security page;
 *  • accepting terms; submitting a form other than a search; typing a one-time sign-in code.
 * Refused outright: typing into a password, card, bank-account or identity-number field (the user types those in the
 * window themselves; Argus never types passwords from memory).
 *
 * Deterministic, from the element's own facts (snapshot.ts ELEMENT_FACTS_JS) and the page's address; errs on the side
 * of asking.
 */
import type { ElementFacts } from "./snapshot.ts";

const PAY = /\b(pay(ment)?|purchase|buy( now| it| again)?|place (my |your |the )?order|order now|complete (my |your |the )?(order|purchase|booking|reservation|checkout)|confirm (and pay|order|purchase|booking|payment|reservation|transfer)|check ?out|proceed to (payment|checkout)|book( now| it| this| a table| table)?|reserve( now| table)?|make (a )?(booking|reservation)|submit (order|payment|booking)|donate|subscribe|start (my |your )?(free )?trial|upgrade|transfer|send money|request money|place bid|bid now|add (card|payment)|1-click|one-click|redeem|top up)\b/i;
const SEND = /\b(send|post|publish|reply( all)?|forward|tweet|retweet|repost|share|comment|submit (message|review|comment|feedback|application)|apply now|message)\b/i;
/** Answering an invitation tells the organiser. */
const INVITE = /\b(rsvp|(accept|decline) (the )?invit(e|ation))\b/i;
/** Public actions under the owner's account; only on buttons with a short name ("Like", "Follow"), not "Sites like this". */
const SOCIAL = /^(\+ ?)?(like|unlike|follow|unfollow|connect|upvote|downvote|react|repost|quote|join( (group|server|channel|community|meeting))?|leave( (group|server|channel|community))?|block( user| account)?|report( post| user| account)?|mute( user| account)?)\b/i;
const SIGNIN = /\b(sign ?in|log ?in|log ?on|continue with (google|apple|microsoft|facebook|github|email)|use (saved|stored) (password|account))\b/i;
const TERMS = /\b(i agree|agree( to| and)?|accept( (the )?terms| and continue| all)?|i accept|terms (of|and) (service|use|conditions)|consent)\b/i;
/** Steps that destroy or end something: asked even on a cookie banner or a plain link. "Cancel" alone (closing a
 *  dialog) isn't one; cancelling an order, a subscription or a booking is. */
const DESTRUCTIVE =
  /\b(delete|remove|discard|erase|wipe|unsubscribe|opt[- ]out|deactivate|terminate|trash|move to (the )?(trash|bin)|empty (the )?(trash|bin|cart)|clear (all|history|everything|data)|cancel (my |your |the |this )?(order|orders|items?|subscriptions?|membership|plan|account|booking|reservation|service|trial|auto-?renew(al)?|payment|transfer)|close (my |your |the |this )?account|end (my |your )?(subscription|membership)|stop (my |your )?(subscription|membership))\b/i;
/** Account and security changes, wherever they are. */
const SECURITY =
  /\b((change|update|reset|set( up)?|remove|turn (on|off)|disable|enable|add|edit|manage|replace) (your |my |the |a )?(password|passcode|pin|e-?mail( address)?|phone( number)?|recovery( email| phone)?|2-?step( verification)?|two-?(step|factor)( authentication| verification)?|2fa|mfa|authenticator( app)?|security (key|question)s?|passkeys?|backup codes?|app passwords?|username|account (name|email|settings)|sign-?in (method|options))|(sign|log) ?out (of )?(all|every|other)|revoke( access)?|remove (this )?device|forget (this )?device|transfer ownership|grant access|authori[sz]e( app| access)?|allow access)\b/i;
/** Pages where a save, switch or choice changes the owner's account (an address on the page itself). */
const ACCOUNT_PAGE =
  /^https?:\/\/(myaccount\.google\.com|accounts\.google\.com|account\.microsoft\.com|account\.live\.com|login\.live\.com|appleid\.apple\.com|account\.apple\.com|[^/]*\/(?:[^?#]*\/)?(settings|account|accounts|security|privacy|profile|preferences|billing|payments?|subscriptions?)(\/|$|\?|#))/i;
/** An app asking for access to the owner's account (OAuth consent). */
const CONSENT_PAGE = /^https?:\/\/[^?#]*(oauth|consent|authori[sz]e|\/o\/oauth2|signin\/oauth)/i;
const SAVE_LIKE = /^(save|save changes|update|apply|confirm|done|ok|turn (on|off)|enable|disable|change|submit|continue|next|yes|allow|grant|authori[sz]e|accept)\b/i;
const COOKIES = /\bcookie|necessary only|essential only/i;

/** click: a button or link; submit: Enter in a field; choose: a dropdown option or unticking a box. */
export type StepKind = "click" | "submit" | "choose";

const isButton = (f: ElementFacts) => f.tag === "button" || f.role === "button" || f.submits || f.type === "submit" || f.type === "button";
const isToggle = (f: ElementFacts) => /^(checkbox|switch|radio)$/.test(f.type || f.role);

/** Why this step needs the user's OK (a sentence for the card), or null. */
export function sensitiveReason(f: ElementFacts, kind: StepKind = "click"): string | null {
  const text = `${f.name} ${f.label}`.trim();
  const cookieBanner = f.context === "cookie" || COOKIES.test(text);
  const page = f.pageUrl ?? "";
  const submitting = f.submits || kind === "submit";
  if (f.formHasCard && submitting) return "It submits a form with card details (a payment).";
  if (DESTRUCTIVE.test(text)) return "It looks like it deletes, removes or cancels something (or unsubscribes).";
  if (SECURITY.test(text)) return "It changes an account or security setting.";
  if (CONSENT_PAGE.test(page) && (SAVE_LIKE.test(f.name) || submitting)) return "It gives an app access to your account.";
  if (kind === "choose") return ACCOUNT_PAGE.test(page) ? "It changes a setting on your account." : null;
  if (PAY.test(text)) return "It looks like it pays for, orders or books something.";
  if (SIGNIN.test(text) && !cookieBanner) return "It signs in to an account.";
  if (submitting && f.formHasPassword) return f.formPasswordFilled ? "It signs in with a password that's already filled in." : "It submits a sign-in form.";
  if (INVITE.test(text) && isButton(f)) return "It answers an invitation (the organiser is told).";
  if (!cookieBanner && TERMS.test(text)) return "It accepts terms or gives consent.";
  if (isToggle(f) && TERMS.test(f.label) && !cookieBanner) return "It accepts terms or gives consent.";
  if (SEND.test(text) && isButton(f)) return "It looks like it sends or posts a message.";
  if (isButton(f) && f.name.length <= 30 && SOCIAL.test(f.name.trim())) return "It acts publicly under your account (a like, follow, repost, join, block or report).";
  if (ACCOUNT_PAGE.test(page) && !cookieBanner && (isToggle(f) || (isButton(f) && SAVE_LIKE.test(f.name)) || submitting)) return "It changes a setting on your account.";
  // Enter in a message box outside any form (chat apps send on Enter).
  if (kind === "submit" && !f.inForm && !isSearchField(f)) return "Pressing Enter there may send a message.";
  if (submitting && !f.searchForm && !isSearchField(f)) return `It submits a form${f.formAction ? ` (to ${f.formAction.slice(0, 80)})` : ""}.`;
  return null;
}

function isSearchField(f: ElementFacts): boolean {
  return f.type === "search" || f.role === "searchbox" || (f.role === "combobox" && /search/i.test(`${f.name} ${f.label}`)) || /^search\b/i.test(f.label || f.name);
}

/** Why the agent must not type into this field, or null. */
export function refuseTyping(f: ElementFacts): string | null {
  if (f.password || /password|passcode|\bpin\b/i.test(`${f.name} ${f.label}`)) return "That's a password field. I never type passwords: please type it yourself in the browser window, then tell me to carry on.";
  if (f.cardField) return "That's a card field. Please type card details yourself in the browser window, then tell me to carry on.";
  if (f.idField) return "That's a bank account or identity number field. Please type it yourself in the browser window, then tell me to carry on.";
  return null;
}

/** Why typing into this field needs the user's OK first, or null. */
export function typingReason(f: ElementFacts): string | null {
  return f.oneTimeCode ? "It types a sign-in or verification code into the page." : null;
}

/** A key `press` sends (session.ts parseKey). */
export interface KeyFacts {
  key: string;
  combo: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

/** Where a key lands (session.ts press): the element's facts, or that it can't be seen into, or nothing has focus. */
export interface KeyTarget {
  facts: ElementFacts | null;
  /** Focus is somewhere Argus can't look into (a frame it couldn't reach, a closed shadow root). */
  opaque: boolean;
  /** The selection in the focused document takes in a private field (a copy would put it on the clipboard). */
  selSecret: boolean;
  /** The site, for the question ("mail.google.com"). */
  host: string;
}

/** Keys that only move about: never a site shortcut worth asking about, with any modifiers. */
const NAV_KEYS = new Set(["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "Escape"]);
/** Keys that change a dropdown's choice. */
const CHOOSE_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);

const isClickish = (f: ElementFacts) =>
  f.tag === "a" || f.tag === "button" || f.tag === "summary" || /^(button|link|menuitem|menuitemcheckbox|menuitemradio|tab|option|checkbox|radio|switch)$/.test(f.role) || f.submits || /^(checkbox|radio|submit|button|reset|image)$/.test(f.type);

/**
 * A key the browser agent wants to press (security review, 2026-12-14): refused, asked about (the reason), or fine.
 *  • Copy or cut while a private field has focus or is in the selection: refused (a secret must never reach the
 *    clipboard, which Argus can read); also when where the focus is can't be seen.
 *  • A character into a password, card or ID field: refused as typing is; into a one-time-code field: asked.
 *  • Enter and Space on a button, link, box or tab: asked as a click on it would be (pay, send, delete...); Enter in a
 *    field: as a submit there. Wherever focus is, another site's payment frame included (session.ts finds it).
 *  • A dropdown's choice changed by keys: as choosing would be (a card's expiry: refused).
 *  • Anything else outside a text box (a letter, #, Shift+I, Enter or Space on the page, Delete, F-keys...) may run
 *    one of the site's own keyboard shortcuts (mail: # deletes, e archives, r replies): asked. Moving about (Tab,
 *    arrows, PageUp/Down, Home/End, Escape), select all and copy are fine.
 */
export function keyVerdict(k: KeyFacts, t: KeyTarget): { refuse: string } | { reason: string | null } {
  const f = t.facts;
  const mod = k.ctrl || k.meta;
  const copy = (mod && !k.alt && /^[cx]$/i.test(k.key)) || (k.shift && !mod && k.key === "Delete");
  if (copy && (f?.secret || t.selSecret))
    return { refuse: "That would copy what's in a private field (a password, card number or code). I never copy those; the user can do it themselves in the browser window." };
  if (copy && t.opaque) return { refuse: "I can't see what that would copy (the focus is somewhere I can't look into), so I won't copy it." };
  const typing = k.key.length === 1 && k.key !== " " && !k.ctrl && !k.alt && !k.meta;
  if (f && typing) {
    const no = refuseTyping(f);
    if (no) return { refuse: no };
  }
  if (f && (k.key === "Enter" || k.key === " ")) {
    if (isClickish(f)) return { reason: sensitiveReason(f, "click") };
    if (k.key === "Enter" && f.editable) return { reason: sensitiveReason(f, "submit") };
  }
  if (f?.editable) {
    if (f.tag === "select" && (CHOOSE_KEYS.has(k.key) || typing)) {
      if (f.cardField) return { refuse: refuseTyping(f) ?? "That's a card field. Please choose it yourself in the browser window, then tell me to carry on." };
      return { reason: sensitiveReason(f, "choose") };
    }
    if (typing) return { reason: typingReason(f) };
    // The field's own editing keys (Backspace, Delete, Space, Control+b...); Enter was dealt with above.
    return { reason: null };
  }
  if (NAV_KEYS.has(k.key) || (mod && !k.alt && !k.shift && /^[ac]$/i.test(k.key))) return { reason: null };
  if (t.opaque) return { reason: `Pressing ${k.combo} inside an embedded part of the page that I can't look into may send or submit something, or run one of the site's own shortcuts.` };
  return { reason: `Pressing “${k.key === " " ? "Space" : k.combo}” on ${t.host || "this site"} outside a text box may run one of the site's own keyboard shortcuts (on mail sites, # deletes, e archives and r replies).` };
}
