/**
 * Which computer-use steps ask the user first (inside a computer_task the user already approved once).
 *
 * The owner's list: sending messages, emails or posts; purchases and payments; deleting files or data; typing into
 * password or payment fields; installing or uninstalling software; changing security, account or system settings;
 * running commands in a terminal or the Run box. The model declares these itself (the step's `sensitive` reason),
 * and this check backs it up from what Windows says about the step: the window's process and title, the UI
 * Automation element under the pointer or in focus (its name, type, password flag), the typed text, the keys.
 * Deterministic, and it errs on the side of asking. Asked every time, whatever the autonomy mode, never remembered
 * (like the browser agent's steps).
 */
import type { ElementFacts } from "../screen/screen.ts";

export interface StepFacts {
  /** click, double_click, right_click, drag, type, key, hold_key, scroll, mouse_down, mouse_up… */
  action: string;
  /** Text being typed. */
  text?: string;
  /** Normalised key names of a key action ("ctrl", "enter"). */
  keys?: string[];
  /** The window the step lands in: under the pointer for mouse steps, in front for keys and typing. */
  window?: { process: string; title: string } | null;
  /** The UI Automation element: under the pointer (mouse) or focused (keys, typing). Null when unknown. */
  element?: ElementFacts | null;
  /** The model's own reason, when it declared one. */
  declared?: string;
}

export interface Sensitive {
  /** For the card's title: "Send a message in Slack?" */
  title: string;
  /** Why it asks. */
  why: string;
  /** Hide the typed text on the card (a password). */
  secret?: boolean;
}

const TERMINALS = new Set(["cmd", "powershell", "pwsh", "windowsterminal", "wt", "conhost", "openconsole", "bash", "wsl", "wslhost", "mintty", "putty", "kitty", "alacritty", "wezterm-gui", "tabby", "hyper", "git-bash", "cygwin", "ubuntu", "debian"]);
const MESSAGING = new Set(["teams", "ms-teams", "slack", "discord", "whatsapp", "whatsapp.root", "telegram", "signal", "outlook", "olk", "hxoutlook", "thunderbird", "skype", "messenger", "phoneexperiencehost", "mailbird", "em client", "mailclient", "zoom", "element", "viber", "line", "wechat", "weixin"]);
const BROWSERS = new Set(["chrome", "msedge", "firefox", "brave", "opera", "vivaldi", "arc", "iexplore", "chromium", "librewolf", "waterfox"]);
/** Web apps in a browser tab whose Enter sends (by window title). */
const WEB_MESSAGING = /\b(gmail|inbox|outlook|mail|whatsapp|messenger|slack|discord|teams|telegram|signal|linkedin|reddit|twitter|x\.com|bluesky|threads|facebook|instagram|messages|chat|mastodon|youtube studio|comment)\b/i;
const SETTINGS_PROCS = new Set(["systemsettings", "regedit", "mmc", "sechealthui", "securityhealthhost", "securityhealthsystray", "gpedit", "lusrmgr", "netplwiz", "useraccountcontrolsettings", "systempropertiesadvanced", "systempropertiesprotection", "systempropertiesremote", "systempropertiescomputername", "credentialuibroker", "msconfig", "services", "taskschd", "compmgmt", "devmgmt", "diskmgmt", "secpol", "wf", "certmgr", "bitlockerwizard", "bitlockerwizardelev", "control", "rundll32", "windowsdefender", "msmpeng", "optionalfeatures", "appwiz", "sysdm"]);
const SETTINGS_TITLES = /\b(control panel|user accounts?|firewall|bitlocker|credential manager|windows security|virus (&|and) threat|defender|device manager|registry editor|group policy|services|task scheduler|system properties|user account control|local users|security policy|certificates|disk management|computer management|programs and features|windows features|internet options|network connections|power options|sign-in options|accounts|privacy|recovery|reset this pc|windows update|developer settings|for developers)\b/i;
const INSTALLERS = /setup|install|uninst|msiexec|winget|choco|scoop|updater|bootstrapper|_is\d|isbew64/i;
/** Control types that change a setting when clicked (navigation such as ListItem, TreeItem, Hyperlink, TabItem doesn't). */
const CHANGES = new Set(["Button", "CheckBox", "RadioButton", "ComboBox", "Slider", "SplitButton", "MenuItem", "Spinner", "Edit", "Custom", ""]);
const CLICKABLE = new Set(["Button", "SplitButton", "MenuItem", "Hyperlink", "ListItem", "Image", "Custom", "Text", "Group", "Pane", "DataItem", "TreeItem", "TabItem", "CheckBox", "RadioButton", ""]);

const PAY = /\b(pay( now)?|payment|purchase|buy( now| it)?|place (my |your |the )?order|order now|complete (my |your |the )?(order|purchase|checkout)|confirm (and pay|order|purchase|payment)|check ?out|proceed to (payment|checkout)|subscribe|upgrade( now)?|donate|transfer( money)?|send money|add (card|payment)|start (my |your )?(free )?trial|rent|pre-?order|in-app purchase)\b/i;
const SEND = /\b(send|post|publish|reply( all)?|tweet|retweet|repost|share|comment|forward|submit|message|upload|go live)\b/i;
const DESTRUCTIVE = /\b(delete|remove|discard|erase|wipe|format|trash|move to (the )?(trash|bin|recycle bin)|empty (the )?(trash|bin|recycle bin)|clear (all|history|data|everything)|permanently|don'?t save|unsubscribe|deactivate|close (my |your |the )?account|cancel (my |your |the )?(order|subscription|membership|account|plan|booking)|reset)\b/i;
const INSTALL = /\b(install|uninstall|re-?install|repair|modify|update now|restart now|get\b|add a (program|feature)|turn windows features)\b/i;
const PASSWORD_WORDS = /password|passcode|passwd|\bpin\b|passphrase|secret|one-time code|2fa|otp|verification code/i;
const CARD_WORDS = /card ?number|cardnumber|\bcc-?(number|num|csc)\b|\bcvv\b|\bcvc\b|\bcsc\b|security code|expir(y|ation)|iban|routing( number)?|account number|sort code|\bbsb\b|swift|\bssn\b|social security/i;

const lower = (s: string | undefined) => String(s ?? "").toLowerCase();

const luhn = (d: string): boolean => {
  if (d.length < 13 || d.length > 19 || /^(\d)\1+$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
};

/**
 * Luhn-valid 13-19 digit runs (spaces and dashes allowed): what a card number looks like. A grouped number next to
 * other groups ("4111 1111 1111 1111 123", the CVV after it) is found too: every run of whole groups is tried.
 */
export function hasCardNumber(text: string): boolean {
  for (const m of String(text).matchAll(/(?:\d[ -]?){13,19}/g)) if (luhn(m[0].replace(/\D/g, ""))) return true;
  for (const m of String(text).matchAll(/\d+(?:[ -]\d+)+/g)) {
    const groups = m[0].split(/[ -]/);
    for (let i = 0; i < groups.length; i++) {
      let d = "";
      for (let j = i; j < groups.length && d.length < 19; j++) if (luhn((d += groups[j]))) return true;
    }
  }
  return false;
}

/** The app's name for a card: "Slack", or the window title's last part. */
export function appName(w: StepFacts["window"]): string {
  if (!w) return "this window";
  const t = w.title.split(/\s[-–—|]\s/).pop()?.trim();
  return t && t.length <= 40 ? t : w.process || "this window";
}

function isTerminal(w: StepFacts["window"]): "terminal" | "run" | null {
  if (!w) return null;
  const p = lower(w.process);
  if (TERMINALS.has(p)) return "terminal";
  if (p === "explorer" && /^run$/i.test(w.title.trim())) return "run";
  if (/^(administrator: )?(command prompt|windows powershell|powershell|terminal)\b/i.test(w.title.trim())) return "terminal";
  return null;
}

function isMessaging(w: StepFacts["window"]): boolean {
  if (!w) return false;
  const p = lower(w.process);
  return MESSAGING.has(p) || (BROWSERS.has(p) && WEB_MESSAGING.test(w.title));
}

function isSettings(w: StepFacts["window"]): boolean {
  if (!w) return false;
  const p = lower(w.process);
  if (p === "rundll32" || p === "control") return true;
  if (SETTINGS_PROCS.has(p)) return true;
  return p === "explorer" && SETTINGS_TITLES.test(w.title);
}

const isEnter = (keys: string[] | undefined) => !!keys?.includes("enter");
const isClick = (a: string) => /click|mouse_up|drag/.test(a);

/** Why this step needs the user's OK first, or null. */
export function sensitiveStep(f: StepFacts): Sensitive | null {
  const w = f.window ?? null;
  const el = f.element ?? null;
  const app = appName(w);
  const elText = el ? `${el.name} ${el.id} ${el.help}`.trim() : "";
  const typing = f.action === "type";
  const keys = f.keys ?? [];
  const enter = isEnter(keys) || (typing && /\n/.test(f.text ?? ""));
  // Enter or Space on a focused control acts like a click on it.
  const pressesControl = (f.action === "key" || f.action === "hold_key") && (enter || keys.includes("space")) && !!el && /Button|MenuItem|Hyperlink|CheckBox|RadioButton|SplitButton/.test(el.type);
  const clicky = isClick(f.action) || pressesControl;

  // Typing into a password or payment field (the field in focus says so, or the words do).
  if (typing && el && (el.password || (el.type === "Edit" && PASSWORD_WORDS.test(elText)))) return { title: `Type into a password field in ${app}?`, why: "It types into a password field.", secret: true };
  if (typing && el && CARD_WORDS.test(elText)) return { title: `Type card or bank details in ${app}?`, why: "It types into a payment field.", secret: true };
  if (typing && hasCardNumber(f.text ?? "")) return { title: `Type what looks like a card number in ${app}?`, why: "The text looks like a card number.", secret: true };

  // Running a command.
  const term = isTerminal(w);
  if (term && (enter || (clicky && el && /^(ok|run)$/i.test(el.name.trim())))) return { title: term === "run" ? "Run a command from the Run box?" : `Run a command in ${app}?`, why: term === "run" ? "It runs what's typed in the Run box." : "It runs a command in a terminal." };

  // Element words: paying, deleting, installing, sending (clicks, or Enter/Space on a focused button).
  // (Only short names: a button's or link's label, not a paragraph that happens to mention "send".)
  if (clicky && el && CLICKABLE.has(el.type) && `${el.name} ${el.help}`.trim().length <= 80) {
    const words = `${el.name} ${el.help}`.trim();
    if (PAY.test(words)) return { title: `${el.name ? `Click “${short(el.name)}”` : "Pay or order"} in ${app}?`, why: "It looks like it pays for or orders something." };
    if (DESTRUCTIVE.test(words)) return { title: `${el.name ? `Click “${short(el.name)}”` : "Delete something"} in ${app}?`, why: "It looks like it deletes, removes or discards something." };
    if (INSTALL.test(words) && (/install|uninstall|repair|modify/i.test(words) || INSTALLERS.test(lower(w?.process)) || lower(w?.process) === "winstore.app")) return { title: `Click “${short(el.name)}” in ${app}?`, why: "It installs, changes or uninstalls software." };
    if (SEND.test(words) && /Button|SplitButton|MenuItem|Hyperlink|Custom|Image|Text/.test(el.type)) return { title: `Click “${short(el.name)}” in ${app}?`, why: "It looks like it sends, posts or shares something." };
  }
  if (clicky && w && INSTALLERS.test(lower(w.process))) return { title: `Click in the installer (${short(w.title || w.process)})?`, why: "It's an installer or uninstaller: a click may install or remove software." };
  if (enter && w && INSTALLERS.test(lower(w.process))) return { title: `Press Enter in the installer (${short(w.title || w.process)})?`, why: "It's an installer or uninstaller." };

  // Sending: Enter in a messaging app (Ctrl+Enter in mail).
  if (enter && isMessaging(w)) return { title: `Send in ${app}?`, why: "Enter here sends a message or posts." };

  // Deleting files: Delete in File Explorer (Shift+Delete skips the Recycle Bin).
  if ((f.action === "key" || f.action === "hold_key") && keys.includes("delete") && w && lower(w.process) === "explorer" && !isSettings(w)) return { title: keys.includes("shift") ? "Permanently delete the selected files?" : "Delete the selected files?", why: keys.includes("shift") ? "Shift+Delete deletes files for good." : "Delete moves the selected files to the Recycle Bin." };

  // Security, account and system settings: anything that changes a control there (navigation doesn't).
  if (isSettings(w)) {
    const changes = typing || enter || (clicky && (!el || CHANGES.has(el.type))) || (f.action === "key" && keys.includes("space"));
    if (changes) return { title: `Change a setting in ${short(w!.title || app)}?`, why: "It changes a Windows security, account or system setting." };
  }

  if (f.declared?.trim()) return { title: `${capital(short(f.declared.trim(), 70))} in ${app}?`, why: "Argus marked this step as sensitive." };
  return null;
}

function short(s: string, n = 40): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1).replace(/[.?!]+$/, "");
}
