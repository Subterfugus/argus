// Runs at the start of every page in the owner's tabs (browser.rs `make_tab`), top page only. When a sign-in form is
// sent, tells the app what was typed so it can offer to save it: { jarvisLogin: { username, password } } to WebView2's
// own message channel, which only the app hears. Nothing is saved, kept or sent anywhere from here, and the page learns
// nothing (it already has what was typed into it). Core decides whether to offer (core/src/vault/index.ts `typed`).
(() => {
  const host = window.chrome && window.chrome.webview;
  if (window !== window.top || !host || typeof host.postMessage !== "function") return;
  const post = host.postMessage.bind(host);
  const USER = /user|e-?mail|log-?in|account|identifier|phone|mobile|\bid\b/i;
  const NOT_USER = /search|coupon|promo|one.?time|otp|captcha|\bcode\b/i;
  const NOT_PASSWORD = /cvv|cvc|csc|card|security.?code|\bpin\b|otp|one.?time|passcode/i;
  const SEND = /^(sign|log) ?-?(in|on|up)\b|^(continue|next|submit|register|join|create|save|change|update|confirm|reset)\b/i;
  // Boxes that were password boxes when typed in: a site's "show password" turns them into plain ones.
  const wasPassword = new WeakSet();
  let last = "";
  let lastAt = 0;

  const inputs = () => {
    const out = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll("*")) {
        if (el.tagName === "INPUT") out.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return out;
  };
  const words = (el) => {
    const w = [el.name, el.id, el.getAttribute("aria-label"), el.placeholder];
    try {
      for (const l of el.labels || []) w.push(l.textContent);
    } catch {}
    return w.filter(Boolean).join(" ").slice(0, 300);
  };
  const auto = (el) => (el.getAttribute("autocomplete") || "").toLowerCase();
  const seen = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 3 && r.height > 3 && getComputedStyle(el).visibility !== "hidden";
  };
  const isPassword = (el) =>
    (el.type === "password" || wasPassword.has(el)) && !!el.value && seen(el) && !/cc-|one-time-code/.test(auto(el)) && !(el.maxLength > 0 && el.maxLength <= 4) && !NOT_PASSWORD.test(words(el));

  function read() {
    const all = inputs();
    const pw = all.filter(isPassword);
    let password = "";
    if (pw.length) {
      // A new password typed twice, or marked as new, is the one to keep; else the last box (current, then new).
      const fresh = pw.find((el) => /new-password/.test(auto(el)));
      const twice = pw.find((el, i) => pw.some((o, j) => j !== i && o.value === el.value));
      password = (fresh || twice || pw[pw.length - 1]).value;
    }
    const text = all.filter((el) => /^(text|email|tel)$/.test(el.type) && !wasPassword.has(el) && el.value.trim() && !NOT_USER.test(words(el)));
    const named = (el) => /(^|\s)(username|email)(\s|$)/.test(auto(el));
    const first = pw[0];
    const before = (el) => !first || !!(el.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING);
    const shown = text.filter(seen);
    const user =
      shown.find((el) => named(el) && before(el)) ||
      shown.filter((el) => before(el) && (USER.test(words(el)) || el.type === "email")).pop() ||
      // With a password on the page, the box just before it is the account, whatever it's called.
      (first && shown.filter((el) => el.form === first.form && before(el)).pop()) ||
      // A password page often carries the account from the page before in a box nobody sees.
      (first && text.find(named));
    return { username: user ? user.value.trim().slice(0, 200) : "", password: password.slice(0, 1001) };
  }

  function tell() {
    let r;
    try {
      r = read();
    } catch {
      return;
    }
    if (!r.username && !r.password) return;
    // A click on the button and the form's own submit are one sign-in.
    const key = JSON.stringify(r);
    const now = Date.now();
    if (key === last && now - lastAt < 2000) return;
    last = key;
    lastAt = now;
    try {
      post({ jarvisLogin: r });
    } catch {}
  }

  addEventListener("input", (e) => {
    const el = e.composedPath()[0];
    if (el && el.tagName === "INPUT" && el.type === "password") wasPassword.add(el);
  }, true);
  addEventListener("submit", (e) => e.isTrusted && tell(), true);
  addEventListener("keydown", (e) => {
    const el = e.composedPath()[0];
    if (e.isTrusted && e.key === "Enter" && el && el.tagName === "INPUT") tell();
  }, true);
  addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    const b = e.composedPath().find((n) => n.nodeType === 1 && (n.tagName === "BUTTON" || n.getAttribute("role") === "button" || (n.tagName === "INPUT" && /^(submit|button|image)$/.test(n.type))));
    if (b && (SEND.test((b.innerText || b.value || b.getAttribute("aria-label") || "").trim()) || (b.type === "submit" && b.form && b.tagName === "INPUT"))) tell();
  }, true);
})();
