/**
 * Filling a sign-in in a tab of Argus's Chrome, in the page, never through the model.
 *
 * Each stage looks for the sign-in fields in the page and its frames (FIELDS_JS), and fills only:
 *   • frames whose address is https and on one of the login's sites (vault/domain.ts pageMatches), with the tab's own
 *     address checked again before every stage (a page that moved to another site gets nothing);
 *   • real inputs: a visible, enabled `input type=password` for the password, a text/email/tel input for the
 *     username, a text/tel/number input for a one-time code;
 *   • never a sign-up or change-password form (a "new-password" field, or two password fields).
 * Two-step sign-ins (the username on one page, the password on the next) and one-time-code pages are stages of the
 * same run. The password is typed by Playwright (Chrome DevTools Protocol input) into the marked field and nowhere
 * else; the result names the site, a masked account and how it ended, never a secret.
 */
import type { Frame, Page } from "playwright-core";
import { maskAccount, pageMatches } from "./domain.ts";
import { HELD_TEXT } from "../browser/inapp.ts";

/** In-page: find and mark the sign-in fields of this document (data-jarvis-fill = u | p | o | s). Runs per frame. */
export const FIELDS_JS = String.raw`(() => {
  const ATTR = "data-jarvis-fill";
  const all = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.tagName === "INPUT" || el.tagName === "BUTTON" || (el.getAttribute && el.getAttribute("role") === "button")) all.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);
  for (const el of all) el.removeAttribute(ATTR);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
  };
  const usable = (el) => visible(el) && !el.disabled && !el.readOnly;
  const labelOf = (el) => {
    const parts = [el.name, el.id, el.getAttribute("autocomplete"), el.getAttribute("aria-label"), el.placeholder];
    try { for (const l of el.labels || []) parts.push(l.textContent); } catch {}
    const by = el.getAttribute("aria-labelledby");
    if (by) for (const id of by.split(/\s+/)) { const n = document.getElementById(id); if (n) parts.push(n.textContent); }
    return parts.filter(Boolean).join(" ").replace(/\s+/g, " ").toLowerCase().slice(0, 300);
  };
  const inputs = all.filter((el) => el.tagName === "INPUT");
  const typeOf = (el) => (el.getAttribute("type") || "text").toLowerCase();
  const OTP = /one.?time|otp|2fa|two.?factor|totp|verification code|verify code|security code|authenticat(ion|or)|\bcode\b|\bmfa\b|passcode/;
  const USER = /user|e-?mail|login|log-in|account|identifier|phone|mobile|\bid\b/;
  const pw = inputs.filter((el) => typeOf(el) === "password" && usable(el));
  const newPassword = pw.some((el) => /new-password/.test(el.getAttribute("autocomplete") || "")) || pw.length >= 2;
  const textish = (el) => ["text", "email", "tel", "number", ""].includes(typeOf(el)) && usable(el);
  const otpInputs = inputs.filter((el) => textish(el) && typeOf(el) !== "email" && ((el.getAttribute("autocomplete") || "") === "one-time-code" || OTP.test(labelOf(el))));
  // A code split over single-character boxes.
  const singles = inputs.filter((el) => textish(el) && el.maxLength === 1);
  let split = null;
  if (singles.length >= 4 && singles.length <= 10) {
    const parent = singles[0].closest("form, fieldset, div") || document.body;
    if (singles.every((el) => parent.contains(el))) split = singles;
  }
  const users = inputs.filter((el) => textish(el) && typeOf(el) !== "number" && !otpInputs.includes(el) && (/^(username|email)$/.test((el.getAttribute("autocomplete") || "").split(/\s+/).pop()) || USER.test(labelOf(el))));
  const formOf = (el) => el.form || el.closest("form");
  let p = pw[0] || null;
  let u = null;
  if (p) {
    const f = formOf(p);
    const before = (el) => !!(el.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING);
    u = users.find((el) => formOf(el) === f && before(el)) || users.find((el) => before(el)) || null;
  } else {
    // A lone username/email box is a sign-in step only when it looks like one: GitHub's home page has a sign-up email
    // box, and the username went into it (2026-11-25). Its form's buttons must not say sign up / join / subscribe, and
    // it must be marked autocomplete=username or sit on a page or form that says sign in / log in / next.
    const SIGNUP = /sign ?up|create (?:a |an |your )?(?:free )?account|register|\bjoin\b|subscribe|newsletter|get started|free trial/i;
    const SIGNIN = /sign ?in|log ?in|log ?on|welcome back|\bnext\b|\bcontinue\b/i;
    const textOf = (el) => (el.innerText || el.value || el.getAttribute("aria-label") || "").trim();
    const signInStep = (el) => {
      const f = formOf(el);
      const btns = f ? [...f.querySelectorAll("button, input[type=submit], [role=button]")].map(textOf).join(" ") : "";
      if (SIGNUP.test(btns) || (f && SIGNUP.test(f.getAttribute("action") || ""))) return false;
      if (/^(username|webauthn)$/.test((el.getAttribute("autocomplete") || "").split(/\s+/).pop())) return true;
      const heads = [document.title, ...[...document.querySelectorAll("h1, h2")].slice(0, 3).map((h) => h.textContent || "")].join(" ");
      return SIGNIN.test(btns) || (SIGNIN.test(heads) && !SIGNUP.test(heads));
    };
    u = users.find(signInStep) || null;
  }
  const o = !p && (otpInputs[0] || (split ? split[0] : null));
  const scope = (p && formOf(p)) || (u && formOf(u)) || (o && formOf(o)) || document;
  const SUBMIT = /^(next|continue|sign ?in|log ?in|log ?on|submit|verify|confirm|done|ok)\b/i;
  const buttons = all.filter((el) => el !== p && el !== u && scope.contains(el) && usable(el) && (el.tagName === "BUTTON" || el.getAttribute("role") === "button" || ["submit", "button"].includes(typeOf(el))));
  const s = buttons.find((el) => typeOf(el) === "submit" || (el.tagName === "BUTTON" && !el.getAttribute("type") && formOf(el))) || buttons.find((el) => SUBMIT.test((el.innerText || el.value || el.getAttribute("aria-label") || "").trim())) || null;
  if (p) p.setAttribute(ATTR, "p");
  if (u) u.setAttribute(ATTR, "u");
  if (o) o.setAttribute(ATTR, "o");
  if (s) s.setAttribute(ATTR, "s");
  return {
    href: location.href,
    password: !!p,
    user: !!u,
    userType: u ? typeOf(u) : "",
    userValue: u ? String(u.value || "").slice(0, 200) : "",
    otp: !!o,
    otpSplit: !!(o && split && o === split[0]),
    otpLength: split ? split.length : (o && o.maxLength > 0 && o.maxLength < 12 ? o.maxLength : 0),
    submit: !!s,
    newPassword,
  };
})()`;

/** Remove the marks again (best effort). */
const CLEAR_JS = `(() => { const walk = (r) => { for (const el of r.querySelectorAll("[data-jarvis-fill]")) el.removeAttribute("data-jarvis-fill"); for (const el of r.querySelectorAll("*")) if (el.shadowRoot) walk(el.shadowRoot); }; walk(document); })()`;

export interface Fields {
  href: string;
  password: boolean;
  user: boolean;
  userType: string;
  userValue: string;
  otp: boolean;
  otpSplit: boolean;
  otpLength: number;
  submit: boolean;
  newPassword: boolean;
}

/** The login as the fill needs it: its sites and secrets come from Proton Pass at the moment of filling. */
export interface FillLogin {
  username: string;
  email: string;
  urls: string[];
  hasTotp: boolean;
  /** Read once, at the moment it's typed. */
  password(): string;
  /** The current one-time code (fetched when a code field shows up). */
  totp(): Promise<string>;
}

export type FillOutcome = "submitted" | "filled" | "2fa" | "code" | "failed";

export interface FillResult {
  outcome: FillOutcome;
  site: string;
  /** One sentence for the model and the Recent list. Never a secret. */
  text: string;
  /** The page had no sign-in form at all (nothing was typed). */
  noForm?: boolean;
}

export interface FillOpts {
  /** Press Enter / the form's button after filling (default true). */
  submit?: boolean;
  /** Only fill a one-time code (the user typed or Argus filled the rest). */
  codeOnly?: boolean;
  /** Tests: plain http on this PC's loopback counts as a site. Never set by the app. */
  allowHttpLoopback?: boolean;
  /** How long to wait for the next stage of a sign-in to appear (default 8 s). */
  stageMs?: number;
  /** How long to wait for a sign-in form to appear on the page at the start (default 6 s). */
  formWaitMs?: number;
  /** Tests: how long a page with no fields left may still draw a code box before the sign-in counts as done (2.5 s). */
  goneMs?: number;
  signal?: AbortSignal;
  /**
   * The owner holds the built-in browser (Take over; BrowserSession.ownerStep): nothing is typed while it's true. Checked
   * before the first field and again before every stage (username, password, code), so a sign-in stops where it was
   * when the owner took over.
   */
  held?: () => boolean;
}

const FILL_TIMEOUT = 8000;

class FillStop extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The sign-in fields of the tab: the top document first, then same-site frames. Null when there are none. */
async function findFields(page: Page, urls: string[], allowHttpLoopback: boolean): Promise<{ frame: Frame; f: Fields } | null> {
  const top = pageMatches(page.url(), urls, { allowHttpLoopback });
  if (!top.ok) throw new FillStop(top.why ?? "That page isn't one of this login's sites.");
  const frames = [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())];
  let best: { frame: Frame; f: Fields } | null = null;
  for (const frame of frames) {
    if (frame.isDetached()) continue;
    // A frame from another site (an ad, a widget, a lookalike) is never looked into.
    if (!pageMatches(frame.url(), urls, { allowHttpLoopback }).ok) continue;
    const f = (await frame.evaluate(FIELDS_JS).catch(() => null)) as Fields | null;
    if (!f) continue;
    // What the document itself says it is, checked too (not only Playwright's idea of the frame's address).
    if (!pageMatches(f.href, urls, { allowHttpLoopback }).ok) continue;
    const score = (f.password ? 4 : 0) + (f.otp ? 3 : 0) + (f.user ? 1 : 0);
    if (!score) continue;
    if (!best || score > ((best.f.password ? 4 : 0) + (best.f.otp ? 3 : 0) + (best.f.user ? 1 : 0))) best = { frame, f };
    if (frame === page.mainFrame() && f.password) break;
  }
  return best;
}

/**
 * A two-factor page that waits for something else (GitHub Mobile's "tap 61", a push to a phone) when the login has a
 * one-time code saved: click its "use your authenticator app" choice so the code can be filled. Only same-site frames;
 * never a recovery/backup code, a text, a call or an email.
 */
const SWITCH_JS = String.raw`(() => {
  const want = /authenticat(?:or|ion) app|use (?:a |an |your )?(?:one[- ]time |verification |security |authentication )?code\b|enter (?:a |the )?(?:one[- ]time |verification |security )?code|\btotp\b/i;
  const not = /recovery|backup|text|sms|call|e-?mail|send/i;
  const more = /more options|other options|try another (?:way|method)|use (?:another|a different) (?:way|method)|other ways to (?:sign|log) in|sign in another way/i;
  const els = [...document.querySelectorAll("a, button, summary, [role=button], [role=link]")];
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const text = (e) => (e.innerText || e.getAttribute("aria-label") || "").trim();
  const el = els.find((e) => { const t = text(e); return t.length < 80 && shown(e) && want.test(t) && !not.test(t); });
  if (el) { el.setAttribute("data-jarvis-fill", "c"); return "code"; }
  // GitHub folds "Use your authenticator app" under "More options".
  const ex = els.find((e) => { const t = text(e); return t.length < 60 && shown(e) && more.test(t); });
  if (ex) { ex.setAttribute("data-jarvis-fill", "c"); return "more"; }
  return false;
})()`;

async function switchToCode(page: Page, urls: string[], allowHttpLoopback: boolean): Promise<boolean> {
  if (!pageMatches(page.url(), urls, { allowHttpLoopback }).ok) return false;
  for (const frame of [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())]) {
    if (frame.isDetached() || !pageMatches(frame.url(), urls, { allowHttpLoopback }).ok) continue;
    for (let step = 0; step < 2; step++) {
      const what = await frame.evaluate(SWITCH_JS).catch(() => false);
      if (!what || (what === "more" && step > 0)) break;
      const ok = await frame
        .locator('[data-jarvis-fill="c"]')
        .first()
        .click({ timeout: FILL_TIMEOUT })
        .then(() => true)
        .catch(() => false);
      await frame.evaluate(`document.querySelectorAll('[data-jarvis-fill="c"]').forEach((e) => e.removeAttribute("data-jarvis-fill"))`).catch(() => {});
      if (!ok) return false;
      if (what === "code") {
        await settle(page);
        return true;
      }
      await page.waitForTimeout(400);
    }
  }
  return false;
}

async function clearMarks(page: Page): Promise<void> {
  for (const frame of page.frames()) if (!frame.isDetached()) await frame.evaluate(CLEAR_JS).catch(() => {});
}

/**
 * Type into a marked field key by key, as a person would (real key events: sites with bot checks such as reCAPTCHA
 * score a value that appears at once, seen on a real site 2026-11-25). Playwright's own error text is never passed on
 * (it could name the call).
 */
async function put(frame: Frame, which: "u" | "p" | "o", value: string, what: string): Promise<void> {
  try {
    const el = frame.locator(`[data-jarvis-fill="${which}"]`).first();
    // No click into the field: a cookie banner over the page blocked it (a real site, 2026-11-25). Typing focuses it.
    await el.fill("", { timeout: FILL_TIMEOUT });
    const typed = await el
      .pressSequentially(value, { delay: 30 + Math.floor(Math.random() * 30), timeout: FILL_TIMEOUT + value.length * 80 })
      .then(() => el.inputValue({ timeout: FILL_TIMEOUT }))
      .then((v) => v === value)
      .catch(() => false);
    if (!typed) await el.fill(value, { timeout: FILL_TIMEOUT });
  } catch {
    throw new FillStop(`Couldn't type the ${what} into the page.`);
  }
}

/**
 * Submit ONCE: click the form's button when it has one (a real click, which is what bot checks expect), else Enter in
 * the field. Never both: pressing Enter and then clicking sent the sign-in twice, and a real site's reCAPTCHA refused it.
 */
async function submitFrom(page: Page, frame: Frame, which: "u" | "p" | "o", hasButton: boolean): Promise<void> {
  let clicked = false;
  if (hasButton) {
    await page.waitForTimeout(250 + Math.floor(Math.random() * 300));
    clicked = await frame
      .locator('[data-jarvis-fill="s"]')
      .first()
      .click({ timeout: FILL_TIMEOUT })
      .then(() => true)
      .catch(() => false);
  }
  if (!clicked)
    await frame
      .locator(`[data-jarvis-fill="${which}"]`)
      .first()
      .press("Enter", { timeout: FILL_TIMEOUT })
      .catch(() => {});
  await settle(page);
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
}

/** Wait for the next stage (the fields to differ from `was`), up to `ms`. */
async function nextStage(page: Page, urls: string[], allowHttpLoopback: boolean, was: Fields | null, ms: number, signal?: AbortSignal, goneMs = 2500, held?: () => boolean): Promise<{ frame: Frame; f: Fields } | null> {
  const key = (x: Fields | null | undefined) => (x ? `${x.href}|${x.password}|${x.otp}|${x.user}` : "none");
  const wasKey = key(was);
  const end = Date.now() + ms;
  let last: { frame: Frame; f: Fields } | null = null;
  let goneSince = 0;
  do {
    if (signal?.aborted) throw new FillStop("Stopped.");
    if (held?.()) throw new FillStop(HELD_TEXT);
    last = await findFields(page, urls, allowHttpLoopback);
    if (key(last?.f) !== wasKey) {
      if (last) return last;
      // No fields now: signed in, or the next step is still drawing. Give a code box a moment to show up.
      goneSince ||= Date.now();
      if (Date.now() - goneSince > goneMs) return null;
    } else goneSince = 0;
    await sleep(400);
  } while (Date.now() < end);
  return last;
}

/**
 * Fill the sign-in for `login` on `page` (already checked to be one of its sites by the caller; checked again here at
 * every stage). Never throws: a failure is an outcome with a reason.
 */
export async function fillSignIn(page: Page, login: FillLogin, opts: FillOpts = {}): Promise<FillResult> {
  const allow = !!opts.allowHttpLoopback;
  const submit = opts.submit !== false;
  const account = login.username || login.email;
  const who = maskAccount(account);
  const first = pageMatches(page.url(), login.urls, { allowHttpLoopback: allow });
  const site = first.site ?? "";
  const done = (outcome: FillOutcome, text: string): FillResult => ({ outcome, site, text });
  if (!first.ok) return done("failed", first.why ?? "That page isn't one of this login's sites.");
  // Chrome drops typing sent to a tab that isn't shown (session.ts IN_PAGE). A sign-in isn't typed from inside the
  // page, and Argus doesn't bring Chrome forward on its own: the user's own typing could land in the password box.
  if ((await page.evaluate("document.visibilityState").catch(() => "visible")) === "hidden") {
    return done("failed", "That tab isn't on screen (Argus's Chrome is minimized, or another tab is in front of it), and Chrome won't take typing there. Show the tab, then ask again.");
  }
  if (opts.held?.()) return done("failed", HELD_TEXT);
  const as = who ? ` as ${who}` : "";
  // Take over between stages: stop before typing anything more.
  const notHeld = () => {
    if (opts.held?.()) throw new FillStop(HELD_TEXT);
  };
  let filledSomething = false;
  let switched = false;
  let last: "user" | "password" | "otp" | null = null;
  try {
    let cur = await findFields(page, login.urls, allow);
    // Sign-in pages often draw their form after load: give it a few seconds before saying there's none.
    for (const end = Date.now() + (opts.formWaitMs ?? 6000); !cur && Date.now() < end; ) {
      if (opts.signal?.aborted) throw new FillStop("Stopped.");
      await sleep(400);
      cur = await findFields(page, login.urls, allow);
    }
    if (!cur && login.hasTotp && (await switchToCode(page, login.urls, allow))) cur = await nextStage(page, login.urls, allow, null, opts.stageMs ?? 8000, opts.signal, opts.goneMs, opts.held);
    if (!cur) return { ...done("failed", `There's no sign-in form on the ${site} page in that tab. Open its sign-in page first.`), noForm: true };
    for (let stage = 0; stage < 5; stage++) {
      if (opts.signal?.aborted) throw new FillStop("Stopped.");
      if (!cur) break;
      notHeld();
      const { frame, f } = cur;
      if (f.newPassword) return done("failed", `That ${site} form looks like a sign-up or change-password form, so I didn't fill it.`);
      if (opts.codeOnly && !f.otp) return done("failed", `There's no one-time code box on the ${site} page.`);
      if (f.password && !opts.codeOnly) {
        if (last === "password") return done("submitted", `Filled the sign-in for ${site}${as} and submitted it, but the page still shows the sign-in form (the password may have been refused, or the site wants a captcha or another check). Look at the page.`);
        const name = f.userType === "email" && login.email ? login.email : account;
        if (f.user && name && f.userValue.trim().toLowerCase() !== name.toLowerCase()) await put(frame, "u", name, "username");
        const secret = login.password();
        if (!secret) return done("failed", `That login has no password saved in Proton Pass.`);
        await put(frame, "p", secret, "password");
        filledSomething = true;
        if (!submit) return done("filled", `Filled the sign-in for ${site}${as}. It isn't submitted: press the sign-in button when you're ready.`);
        await submitFrom(page, frame, "p", f.submit);
        last = "password";
        cur = await nextStage(page, login.urls, allow, f, opts.stageMs ?? 8000, opts.signal, opts.goneMs, opts.held);
        // Past the password, a page with no fields may be a phone prompt with an authenticator-app choice.
        if (!cur && login.hasTotp && !switched && (await switchToCode(page, login.urls, allow))) {
          switched = true;
          cur = await nextStage(page, login.urls, allow, null, opts.stageMs ?? 8000, opts.signal, opts.goneMs, opts.held);
        }
        continue;
      }
      if (f.otp) {
        if (last === "otp") return done("code", `Filled the one-time code for ${site}${as}, but the page still asks for a code (it may have been refused). Look at the page.`);
        if (!login.hasTotp) return done("2fa", `${filledSomething ? `Filled the sign-in for ${site}${as}; ` : ""}${site} is asking for a one-time code, and this login has none saved in Proton Pass. Enter the code yourself (or approve it on your phone).`);
        const code = await login.totp();
        notHeld();
        if (f.otpSplit) {
          try {
            await frame.locator('[data-jarvis-fill="o"]').first().click({ timeout: FILL_TIMEOUT });
            await page.keyboard.type(code, { delay: 40 });
          } catch {
            throw new FillStop("Couldn't type the code into the page.");
          }
        } else await put(frame, "o", code, "code");
        filledSomething = true;
        if (!submit) return done("filled", `Filled the one-time code for ${site}${as}. It isn't submitted yet.`);
        await submitFrom(page, frame, "o", f.submit);
        last = "otp";
        cur = await nextStage(page, login.urls, allow, f, opts.stageMs ?? 8000, opts.signal, opts.goneMs, opts.held);
        continue;
      }
      if (f.user && !opts.codeOnly) {
        if (last === "user") return done("failed", `Filled the username for ${site}${as}, but the page didn't move on to the password. Look at the page.`);
        if (last === "password" || last === "otp") break;
        const name = f.userType === "email" && login.email ? login.email : account;
        if (!name) return done("failed", "That login has no username or email saved in Proton Pass.");
        if (f.userValue.trim().toLowerCase() !== name.toLowerCase()) await put(frame, "u", name, "username");
        filledSomething = true;
        if (!submit) return done("filled", `Filled the username for ${site}${as}. Press Next, then ask me again for the password.`);
        await submitFrom(page, frame, "u", f.submit);
        last = "user";
        cur = await nextStage(page, login.urls, allow, f, opts.stageMs ?? 8000, opts.signal, opts.goneMs, opts.held);
        continue;
      }
      break;
    }
    if (last === "otp") return done("submitted", `Signed in to ${site}${as} with the password and a one-time code from Proton Pass.`);
    if (last === "password") return done("submitted", `Filled the sign-in for ${site}${as} and submitted it.`);
    if (last === "user") return done("failed", `Filled the username for ${site}${as}, but no password box came up. Look at the page.`);
    return done("failed", `There's no sign-in form on the ${site} page in that tab.`);
  } catch (e) {
    // After the password (or code) went in, a page that moved on to another site is the sign-in finishing: a school's
    // Microsoft sign-in hands back to the school (login.microsoftonline.com → the school's own domain, 2026-11-25). Nothing
    // more is filled there; it's only reported.
    if (e instanceof FillStop && (last === "password" || last === "otp")) {
      const now = pageMatches(page.url(), login.urls, { allowHttpLoopback: allow });
      if (!now.ok) {
        let host = "";
        try {
          host = new URL(page.url()).hostname;
        } catch {}
        return done("submitted", `Filled the sign-in for ${site}${as}${last === "otp" ? " with a one-time code" : ""} and submitted it; the page went on to ${host || "another site"}, which usually means it worked.`);
      }
    }
    const why = e instanceof FillStop ? e.message : "Something on the page got in the way.";
    return done("failed", `${filledSomething ? `Started the sign-in for ${site}${as}, then stopped: ` : ""}${why}`);
  } finally {
    await clearMarks(page).catch(() => {});
  }
}
