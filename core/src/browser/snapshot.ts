/**
 * What the browser agent reads of a page: a compact text snapshot in reading order, with every element it can
 * act on given a ref ("[e7] button "Book a table""). Refs are written into the page as data-jr attributes, so
 * an action finds exactly the element the model saw; each snapshot renumbers them.
 *
 * The in-page code is a string (no DOM types in core's TypeScript), run with Page.evaluate.
 */

/**
 * In-page: is this a field whose contents Argus must never see? (The owner, 2026-12-14: "The user should be able to
 * put passwords and stuff in the browser without the ai knowing the sensitive info".) Passwords, one-time and
 * recovery codes, PINs, card numbers and security codes, bank, tax and identity numbers, keys and tokens: by type,
 * autocomplete, or the words on and around the field. Once a field is found it's marked data-jr-secret and stays
 * secret, so a "show password" button that turns it into a plain text box doesn't uncover it. The mark's value says
 * what kind when a shape (not the field's own words) found it: "card" (refused as a card field) or "code" (asked about
 * as a one-time code).
 *
 * Shapes beyond the field's own words (security review, 2026-12-14):
 *  • a card-expiry <select> (autocomplete cc-*, words like exp month / expiry year, or a month/year select next to a
 *    card number): which option is chosen is the secret;
 *  • digit-per-box widgets: two or more short boxes (maxlength 1-4) that are the only fields in their container, whose
 *    group or boxes say card, CVV, code, PIN, SSN... (minus zip / postal / area / promo code), or four or more
 *    single-digit boxes with nothing said at all (a code); every box of the group is marked;
 *  • a numeric field with no telling name or label at all, right next to a card field (a nameless CVV or card number).
 * Fields inside an open shadow root are read with their own root's labels. A closed shadow root can't be seen into
 * from the page (the snapshot can't read it either; screenshots cover it through DevTools, session.ts).
 * Used by the snapshot (no value, just "filled"), the element facts, and the screenshot mask (session.ts).
 */
export const SECRET_FIELD_FN = String.raw`(el) => {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName;
  if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && !el.isContentEditable) return false;
  if (el.hasAttribute("data-jr-secret")) return true;
  const SECRET_WORDS = /(pass ?word|passwd|\bpwd\b|passcode|pass ?phrase|\bpin\b|card ?(no|num)|cc ?(no|num)|\bpan\b|\bcvv|\bcvc|\bcsc\b|\bcid\b|security ?code|cc ?exp|expir|\bssn\b|social ?security|tax ?id|\btin\b|\bitin\b|\bein\b|routing ?(no|num)|account ?(no|num)|\biban\b|sort ?code|\bbsb\b|passport ?(no|num)|licen[cs]e ?(no|num)|one ?time|verification ?code|auth(entication)? ?code|\botp\b|\b2fa\b|\bmfa\b|totp|recovery ?(code|key)|backup ?code|secret|seed ?phrase|mnemonic|private ?key|api ?key|access ?token)/i;
  const tidy = (w) => w.replace(/[_\-.]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
  const short = (t) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > 100 ? "" : t; };
  // Labels are looked up in the field's own root (an open shadow root has its own ids), then the document.
  const byId = (r, i) => (r && r.getElementById ? r.getElementById(i) : null) || document.getElementById(i);
  const wordsOf = (f) => {
    const r = f.getRootNode();
    let w = [f.name, f.id, f.getAttribute("aria-label"), f.getAttribute("placeholder"), f.getAttribute("title"), f.getAttribute("autocomplete")].join(" ");
    const lb = f.getAttribute("aria-labelledby");
    if (lb) w += " " + lb.split(/\s+/).map((i) => byId(r, i)?.innerText || "").join(" ");
    if (f.id) { const q = 'label[for="' + CSS.escape(f.id) + '"]'; const l = (r && r.querySelector ? r.querySelector(q) : null) || document.querySelector(q); if (l) w += " " + l.innerText; }
    const wrap = f.closest("label");
    if (wrap) w += " " + wrap.innerText;
    return tidy(w);
  };
  const type = (el.getAttribute("type") || "").toLowerCase();
  if (tag === "INPUT" && /^(hidden|checkbox|radio|submit|button|reset|image|file|range|color)$/.test(type)) return false;
  const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
  const mark = (f, kind) => f.setAttribute("data-jr-secret", kind || "");
  const top = (p) => !p || p === document.body || p === document.documentElement;
  const textual = (f) => f.tagName === "INPUT" && /^(|text|tel|number|password)$/.test((f.getAttribute("type") || "").toLowerCase());
  const cardWords = (f) => /(^|\s)cc-(number|csc|exp)/.test((f.getAttribute("autocomplete") || "").toLowerCase()) || /card ?(no|num)|cardnumber|cc ?(no|num)|\bcvv|\bcvc|\bcsc\b|security ?code/i.test(tidy([f.name, f.id, f.getAttribute("aria-label"), f.getAttribute("placeholder")].join(" ")));
  // A card field within two levels up (not the whole page).
  const nearCard = (f, levels) => {
    for (let p = f.parentElement, i = 0; !top(p) && i < levels; p = p.parentElement, i++)
      for (const o of p.querySelectorAll("input")) if (o !== f && (cardWords(o) || o.getAttribute("data-jr-secret") === "card")) return true;
    return false;
  };
  if (tag === "SELECT") {
    const w = wordsOf(el);
    const yes = /(^|\s)cc-/.test(ac) || /(card|\bcc\b).{0,20}(exp|month|year|\bmm\b|\byy)|\bexp(iry|iration|ires)?\b.{0,12}(month|year|date|\bmm\b|\byy)|\bexp ?(mm|yy)/i.test(w) || (/(month|year|\bmm\b|\byy)/i.test(w) && nearCard(el, 3));
    if (yes) mark(el, "card");
    return yes;
  }
  if (type === "password" || /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/.test(ac) || SECRET_WORDS.test(wordsOf(el))) return mark(el, ""), true;
  if (!textual(el)) return false;
  // A digit-per-box widget: the container (up to three levels up) whose fields are all short boxes.
  const box = (f) => textual(f) && f.maxLength >= 1 && f.maxLength <= 4;
  if (box(el)) {
    for (let p = el.parentElement, i = 0; !top(p) && i < 3; p = p.parentElement, i++) {
      const fields = [...p.querySelectorAll("input,select,textarea")].filter((f) => !/^(hidden|submit|button|reset|image)$/i.test(f.type || ""));
      if (!fields.every(box)) break;
      if (fields.length < 2) continue;
      let w = fields.map(wordsOf).join(" ") + " " + tidy([p.getAttribute("aria-label"), (p.getAttribute("aria-labelledby") || "").split(/\s+/).map((i) => i && byId(p.getRootNode(), i)?.innerText).join(" "), p.querySelector("legend")?.innerText].join(" "));
      for (let q = p, j = 0; q && j < 2; q = q.parentElement, j++) w += " " + short(q.previousElementSibling?.innerText);
      w = w.replace(/\b(zip|postal|post|area|promo|coupon|discount|gift|voucher|country|dialing|dial|referral) ?codes?\b/gi, " ");
      const kind = /card|\bcc\b|\bcvv|\bcvc|\bcsc\b|security ?code/i.test(w) ? "card" : "code";
      const said = SECRET_WORDS.test(w) || /\bcodes?\b|\bcvv|\bcvc|card/i.test(w);
      const digits = fields.length >= 4 && fields.every((f) => f.maxLength === 1);
      if (said || digits) {
        for (const f of fields) mark(f, kind);
        return true;
      }
      break;
    }
  }
  // No telling name or label at all, but numeric and right beside a card field: a nameless CVV or card number.
  const numeric = /^(numeric|decimal|tel)$/i.test(el.getAttribute("inputmode") || "") || /^(tel|number)$/.test(type) || /\\d|\[0-9\]/.test(el.getAttribute("pattern") || "");
  const telling = wordsOf(el).replace(/\b(input|field|text|form|value|data|entry|box)\b/gi, " ").match(/[a-z]{3,}/i);
  if (numeric && !telling && nearCard(el, 2)) return mark(el, "card"), true;
  return false;
}`;

/**
 * In-page: build the snapshot. Arg: { max: number, prefix?: string }. Returns { url, title, text, refs, truncated, frames }.
 *
 *  • `prefix` ("f2"): the snapshot of an embedded frame, whose refs are "f2e1", "f2e2"... (session.ts finds the frame
 *    by it). The main page's visible frames get a line "[frame f2] <name>" where they sit, and data-jrf="f2".
 *  • An element that wasn't there at this document's previous snapshot is marked "*" ("*[e14] button "Confirm""): what
 *    the last step opened (a menu, a dialog, suggestions). The first snapshot of a document marks nothing.
 */
export const SNAPSHOT_JS = String.raw`(opts) => {
  const secretField = ${SECRET_FIELD_FN};
  const max = opts.max || 12000;
  const prefix = opts.prefix || "";
  for (const e of document.querySelectorAll("[data-jr]")) e.removeAttribute("data-jr");
  if (!prefix) for (const e of document.querySelectorAll("[data-jrf]")) e.removeAttribute("data-jrf");
  const before = window.__jrSeen;
  const seenNow = new WeakSet();
  const INTERACTIVE_ROLES = new Set(["button","link","checkbox","radio","tab","menuitem","menuitemcheckbox","menuitemradio","option","switch","combobox","textbox","searchbox","slider","spinbutton","listbox"]);
  const SKIP = new Set(["SCRIPT","STYLE","NOSCRIPT","TEMPLATE","SVG","CANVAS","HEAD","META","LINK"]);
  const out = [];
  let used = 0, n = 0, truncated = false, frames = 0;
  const clean = (s, m) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > m ? s.slice(0, m - 1) + "\u2026" : s; };
  const visible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0 && st.display !== "contents") return false;
    return true;
  };
  const push = (line) => {
    if (truncated) return;
    if (used + line.length > max) { truncated = true; return; }
    out.push(line); used += line.length + 1;
  };
  const labelOf = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria;
    const lb = el.getAttribute("aria-labelledby");
    if (lb) { const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" "); if (t.trim()) return t; }
    if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) return l.innerText; }
    const wrap = el.closest("label");
    if (wrap) return wrap.innerText;
    const tag = el.tagName;
    if (tag === "INPUT" && /^(submit|button|reset)$/i.test(el.type)) return el.value;
    if (secretField(el)) return el.getAttribute("placeholder") || el.getAttribute("title") || el.name || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return el.getAttribute("placeholder") || el.getAttribute("title") || el.name || "";
    if (tag === "IMG") return el.alt || "";
    return el.innerText || el.getAttribute("title") || el.querySelector("img[alt]")?.alt || "";
  };
  const isInteractive = (el) => {
    const tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return true;
    if (tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY") return true;
    if (tag === "INPUT") return el.type !== "hidden";
    const role = el.getAttribute("role");
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return true;
    return false;
  };
  const describe = (el) => {
    const tag = el.tagName;
    const role = el.getAttribute("role");
    let kind = role || (tag === "A" ? "link" : tag === "SELECT" ? "select" : tag === "TEXTAREA" ? "textarea" : tag === "INPUT" ? "input" : tag === "SUMMARY" ? "summary" : el.isContentEditable ? "editable" : tag.toLowerCase());
    const bits = [];
    if (tag === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      if (t === "checkbox" || t === "radio") kind = t;
      else if (/^(submit|button|reset|image)$/.test(t)) kind = "button";
      else bits.push("type=" + t);
      if ((t === "checkbox" || t === "radio") && el.checked) bits.push("checked");
      if (secretField(el)) bits.push(t === "password" ? "password" : "private", el.value ? "filled, hidden from you" : "empty");
      else if (!/^(checkbox|radio|submit|button|reset|image|file)$/.test(t) && el.value) bits.push('value="' + clean(el.value, 80) + '"');
    }
    if (tag === "TEXTAREA" && secretField(el)) bits.push("private", el.value ? "filled, hidden from you" : "empty");
    else if (tag === "TEXTAREA" && el.value) bits.push('value="' + clean(el.value, 120) + '"');
    if (tag === "SELECT") {
      // A private one (a card's expiry) lists its options but not which is chosen.
      const hide = secretField(el);
      const opts = [...el.options].slice(0, 25).map((o) => (o.selected && !hide ? "*" : "") + clean(o.label || o.text, 40));
      bits.push("options: " + opts.join(" | ") + (el.options.length > 25 ? " | \u2026" : ""));
      if (hide) bits.push("private", el.selectedIndex > 0 ? "chosen, hidden from you" : "nothing chosen yet");
    }
    if (role === "checkbox" || role === "switch" || role === "radio") { if (el.getAttribute("aria-checked") === "true") bits.push("checked"); }
    if (el.getAttribute("aria-expanded")) bits.push("expanded=" + el.getAttribute("aria-expanded"));
    if (el.isContentEditable && tag !== "INPUT" && tag !== "TEXTAREA" && secretField(el)) bits.push("private", el.textContent.trim() ? "filled, hidden from you" : "empty");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") bits.push("disabled");
    if (el.required || el.getAttribute("aria-required") === "true") bits.push("required");
    if (tag === "A") { const h = el.getAttribute("href") || ""; if (h && !h.startsWith("javascript:") && h !== "#") bits.push("\u2192 " + clean(h, 80)); }
    return { kind, bits };
  };
  const walk = (node, depth) => {
    if (truncated) return;
    for (const child of node.childNodes) {
      if (truncated) return;
      if (child.nodeType === 3) {
        const p = child.parentElement;
        if (!p || p.closest("[data-jr]") || p.closest("label")?.querySelector("[data-jr]")) continue;
        const t = clean(child.textContent, 300);
        if (t) push(t);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child;
      if (SKIP.has(el.tagName.toUpperCase())) continue;
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
        // Only the main page's frames are read (one level), and only ones big enough to hold something to use.
        if (prefix || !visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 24) continue;
        const id = "f" + (++frames);
        el.setAttribute("data-jrf", id);
        let host = "";
        try { host = new URL(el.src, location.href).hostname; } catch {}
        push("[frame " + id + "] " + clean(el.title || el.getAttribute("aria-label") || el.name || host || "embedded page", 80));
        continue;
      }
      if (!visible(el)) continue;
      if (/^H[1-6]$/.test(el.tagName)) { const t = clean(el.innerText, 200); if (t) push("#".repeat(Number(el.tagName[1])) + " " + t); continue; }
      if (isInteractive(el)) {
        const ref = prefix + "e" + (++n);
        el.setAttribute("data-jr", ref);
        seenNow.add(el);
        const fresh = before && !before.has(el) ? "*" : "";
        const { kind, bits } = describe(el);
        const name = clean(labelOf(el), 120);
        push(fresh + "[" + ref + "] " + kind + (name ? ' "' + name + '"' : "") + (bits.length ? " (" + bits.join(", ") + ")" : ""));
        if (el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.tagName === "INPUT") continue;
        // A link or button wrapping other controls: keep going inside it (its text is already its name).
        if (el.querySelector("a[href],button,input,select,textarea,[role=button],[role=link]")) walk(el, depth + 1);
        continue;
      }
      if (el.tagName === "IMG") { const a = clean(el.alt, 100); if (a) push("[image] " + a); continue; }
      if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
      walk(el, depth + 1);
    }
  };
  if (document.body) walk(document.body, 0);
  window.__jrSeen = seenNow;
  // Merge runs of short text lines so the snapshot reads like the page.
  const merged = [];
  const marked = (l) => /^\*?\[|^#/.test(l);
  for (const l of out) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && !marked(l) && !marked(prev) && prev.length + l.length < 200) merged[merged.length - 1] = prev + " " + l;
    else merged.push(l);
  }
  return { url: location.href, title: document.title, text: merged.join("\n"), refs: n, truncated, frames };
}`;

/** In-page: facts about an element, for the sensitive-action rules. Arg: the element. */
const FACTS_OF_FN = String.raw`(el) => {
  const secretField = ${SECRET_FIELD_FN};
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 200);
  const form = el.form || el.closest("form");
  const fields = form ? [...form.querySelectorAll("input,select,textarea")] : [];
  const cardRe = /(card.?num|cc-?num|cardnumber|cvv|cvc|csc|security.?code|cc-exp|expir)/i;
  const isCard = (f) => (secretField(f) && f.getAttribute("data-jr-secret") === "card") || /^cc-/.test(f.getAttribute("autocomplete") || "") || cardRe.test((f.name || "") + " " + (f.id || "") + " " + (f.getAttribute("autocomplete") || "") + " " + (f.getAttribute("aria-label") || "") + " " + (f.placeholder || ""));
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "").toLowerCase();
  const fieldText = (f) => { const l = f.id ? document.querySelector('label[for="' + CSS.escape(f.id) + '"]') : null; return [f.name, f.id, f.getAttribute("autocomplete"), f.getAttribute("aria-label"), f.getAttribute("placeholder"), l ? l.innerText : "", f.closest("label")?.innerText].filter(Boolean).join(" ").replace(/[_-]+/g, " "); };
  // A field's name never comes from what's typed in it (it reaches the model and the approval card).
  const isButton = tag === "input" && /^(submit|button|reset)$/.test(type);
  const secret = secretField(el);
  // Where keys are text rather than the page's own shortcuts: a text box, a dropdown, an editable area.
  const editable = tag === "textarea" || tag === "select" || el.isContentEditable || (tag === "input" && !/^(checkbox|radio|submit|button|reset|image|file|range|color|hidden)$/.test(type)) || /^(textbox|searchbox|combobox|spinbutton)$/.test(el.getAttribute("role") || "");
  const name = clean(el.getAttribute("aria-label") || (tag === "input" ? (isButton ? el.value : "") || el.placeholder || el.name : secret || el.isContentEditable ? "" : el.innerText) || el.getAttribute("title") || "");
  let label = "";
  if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) label = clean(l.innerText); }
  if (!label && el.closest("label")) label = clean(el.closest("label").innerText);
  let context = "";
  for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) { const t = (p.id + " " + p.className + " " + (p.getAttribute("aria-label") || "")).toString(); if (/cookie|consent|gdpr/i.test(t)) { context = "cookie"; break; } }
  const submits = tag === "button" ? (type === "" || type === "submit") && !!form : tag === "input" ? /^(submit|image)$/.test(type) : false;
  const search = !!form && (form.getAttribute("role") === "search" || fields.some((f) => f.type === "search") || (fields.filter((f) => !/^(hidden|submit|button)$/.test(f.type)).length <= 1 && fields.some((f) => /^(q|query|search|s|keywords?)$/i.test(f.name || ""))));
  return {
    tag, type, role: el.getAttribute("role") || "", name, label, context,
    href: tag === "a" ? el.href || "" : "",
    newTab: (el.closest("a[href]")?.target || (submits ? form?.target : "") || "") === "_blank",
    password: type === "password",
    secret,
    cardField: (tag === "input" || tag === "select") && isCard(el),
    editable,
    oneTimeCode: tag === "input" && (el.getAttribute("data-jr-secret") === "code" || /one-time-code/i.test(el.getAttribute("autocomplete") || "") || /(\botp\b|one.?time|verification.?code|2fa|mfa|totp|sign.?in.?code|login.?code|confirmation.?code)/i.test(fieldText(el))),
    idField: (tag === "input" || tag === "textarea") && /(\bssn\b|social.?security|tax.?id|\btin\b|routing.?(no|num)|account.?(no|num)|iban|sort.?code|\bbsb\b|passport.?(no|num)|driver.?s?.?licen[cs]e.?(no|num))/i.test(fieldText(el)),
    inForm: !!form,
    submits,
    searchForm: search,
    formHasPassword: fields.some((f) => f.type === "password"),
    formPasswordFilled: fields.some((f) => f.type === "password" && !!f.value),
    formHasCard: fields.some(isCard),
    formAction: form ? clean(form.getAttribute("action") || "") : "",
  };
}`;

/** In-page: facts about the element with a ref, for the sensitive-action rules. Arg: ref. Null if gone. */
export const ELEMENT_FACTS_JS = String.raw`(ref) => {
  const el = document.querySelector('[data-jr="' + ref + '"]');
  return el ? (${FACTS_OF_FN})(el) : null;
}`;

/**
 * In-page: what a key pressed now would land on in this document: the element with focus, followed into open shadow
 * roots. Returns { facts } for an element; { frame: mark } when focus is in an embedded frame (the frame element gets
 * data-jr-focusframe=mark, so the caller can find that frame and look again inside it); { opaque: true } when focus is
 * on a host whose (closed) shadow root can't be looked into; { none: true } when nothing has focus (the page itself).
 * Also says whether the selection holds a private field (a copy would put it on the clipboard). Arg: a mark.
 */
export const FOCUS_FACTS_JS = String.raw`(markId) => {
  const secretField = ${SECRET_FIELD_FN};
  for (const e of document.querySelectorAll("[data-jr-focusframe]")) e.removeAttribute("data-jr-focusframe");
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  const sel = getSelection();
  let selSecret = false;
  if (sel && !sel.isCollapsed) {
    const fields = [];
    const visit = (root) => { for (const f of root.querySelectorAll("input,textarea,select,[contenteditable]")) fields.push(f); for (const h of root.querySelectorAll("*")) if (h.shadowRoot) visit(h.shadowRoot); };
    visit(document);
    selSecret = fields.some((f) => secretField(f) && sel.containsNode(f, true));
  }
  if (!a || a === document.body || a === document.documentElement) return { none: true, selSecret };
  if (a.tagName === "IFRAME" || a.tagName === "FRAME") { a.setAttribute("data-jr-focusframe", markId); return { frame: markId, selSecret }; }
  // A custom element with focus but no (open) shadow root to follow: a closed one may hold the real field.
  if (a.tagName.includes("-") && !a.shadowRoot && !a.matches("input,textarea,select,button,a")) return { opaque: true, selSecret };
  return { facts: (${FACTS_OF_FN})(a), selSecret };
}`;

export interface ElementFacts {
  tag: string;
  type: string;
  role: string;
  name: string;
  label: string;
  context: string;
  href: string;
  /** A link (or form) that opens in a new tab. */
  newTab?: boolean;
  password: boolean;
  /** A field whose contents are hidden from the model (SECRET_FIELD_FN). */
  secret?: boolean;
  cardField: boolean;
  /** Keys typed there are text (a text box, dropdown, editable area), not the site's own shortcuts. */
  editable?: boolean;
  /** A one-time sign-in or verification code field (asked before typing). */
  oneTimeCode?: boolean;
  /** A bank account, routing, tax or identity number field (never typed into). */
  idField?: boolean;
  /** The page the element is on (set by session.ts, not the in-page code). */
  pageUrl?: string;
  inForm: boolean;
  submits: boolean;
  searchForm: boolean;
  formHasPassword: boolean;
  formPasswordFilled: boolean;
  formHasCard: boolean;
  formAction: string;
}

export interface Snapshot {
  url: string;
  title: string;
  text: string;
  refs: number;
  truncated: boolean;
  frames: number;
}

/** A ref the model gave ("e7", "[e7]", "*[e7]", "ref=e7", a frame's "f2e7") in canonical form, or null. */
export function normRef(r: unknown): string | null {
  const m = /^\s*\*?\[?(?:ref\s*=\s*)?((?:f\d{1,3})?e\d{1,5})\]?\s*$/i.exec(String(r ?? ""));
  return m ? m[1]!.toLowerCase() : null;
}
