/**
 * Key names for computer use ("ctrl+l", "alt+tab", "win+r", "Page_Down", "shift+F10") → Windows virtual-key codes.
 * Accepts the xdotool-style names Anthropic's computer-use models use (Return, BackSpace, Page_Up, super) as well as
 * the Windows ones (Enter, Backspace, PgUp, win). A character with no name ("," "/" "a") is sent as a negative code
 * (-charCode): the native side turns it into a key with VkKeyScan, for the user's keyboard layout.
 *
 * Refused (the agent never sends them): the stop key (STOP_KEY: it would stop itself, and it must stay the user's),
 * Ctrl+Alt+Delete (Windows ignores it from software anyway) and Win+L (locks the user out).
 */

/** The global key that stops a computer task (the desktop app registers it while one runs). */
export const STOP_KEY = "Ctrl+Alt+End";

const MOD: Record<string, number> = {
  ctrl: 0x11, control: 0x11, ctl: 0x11, lctrl: 0xa2, rctrl: 0xa3, control_l: 0xa2, control_r: 0xa3,
  alt: 0x12, lalt: 0xa4, ralt: 0xa5, alt_l: 0xa4, alt_r: 0xa5, altgr: 0xa5, option: 0x12,
  shift: 0x10, lshift: 0xa0, rshift: 0xa1, shift_l: 0xa0, shift_r: 0xa1,
  win: 0x5b, windows: 0x5b, super: 0x5b, super_l: 0x5b, super_r: 0x5c, meta: 0x5b, cmd: 0x5b, command: 0x5b, lwin: 0x5b, rwin: 0x5c, start: 0x5b,
};

const NAMED: Record<string, number> = {
  enter: 0x0d, return: 0x0d, kp_enter: 0x0d,
  tab: 0x09, iso_left_tab: 0x09,
  esc: 0x1b, escape: 0x1b,
  space: 0x20, spacebar: 0x20,
  backspace: 0x08, back_space: 0x08, bksp: 0x08,
  delete: 0x2e, del: 0x2e, kp_delete: 0x2e,
  insert: 0x2d, ins: 0x2d,
  home: 0x24, end: 0x23,
  pageup: 0x21, page_up: 0x21, pgup: 0x21, prior: 0x21,
  pagedown: 0x22, page_down: 0x22, pgdn: 0x22, next: 0x22,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  arrowleft: 0x25, arrowup: 0x26, arrowright: 0x27, arrowdown: 0x28,
  capslock: 0x14, caps_lock: 0x14, numlock: 0x90, num_lock: 0x90, scrolllock: 0x91, scroll_lock: 0x91,
  printscreen: 0x2c, print: 0x2c, prtsc: 0x2c, pause: 0x13, break: 0x13,
  menu: 0x5d, apps: 0x5d, contextmenu: 0x5d,
  plus: 0xbb, minus: 0xbd, comma: 0xbc, period: 0xbe, equal: 0xbb, equals: 0xbb,
  volumeup: 0xaf, volume_up: 0xaf, volumedown: 0xae, volume_down: 0xae, volumemute: 0xad, mute: 0xad,
  audionext: 0xb0, audioprev: 0xb1, audioplay: 0xb3, playpause: 0xb3, mediaplaypause: 0xb3,
  kp_0: 0x60, kp_1: 0x61, kp_2: 0x62, kp_3: 0x63, kp_4: 0x64, kp_5: 0x65, kp_6: 0x66, kp_7: 0x67, kp_8: 0x68, kp_9: 0x69,
  kp_multiply: 0x6a, kp_add: 0x6b, kp_subtract: 0x6d, kp_decimal: 0x6e, kp_divide: 0x6f,
};

export interface ParsedCombo {
  /** Virtual-key codes, modifiers first; negative = a character for VkKeyScan. */
  vks: number[];
  /** Normalised names ("ctrl", "shift", "enter", "a"), for the safety checks and labels. */
  names: string[];
}

const MOD_NAME: Record<number, string> = { 0x11: "ctrl", 0xa2: "ctrl", 0xa3: "ctrl", 0x12: "alt", 0xa4: "alt", 0xa5: "alt", 0x10: "shift", 0xa0: "shift", 0xa1: "shift", 0x5b: "win", 0x5c: "win" };

function keyName(raw: string): { vk: number; name: string } {
  const k = raw.trim();
  const low = k.toLowerCase();
  // Own keys only: "__proto__" or "constructor" must not find Object.prototype's members.
  if (Object.hasOwn(MOD, low)) return { vk: MOD[low]!, name: MOD_NAME[MOD[low]!]! };
  if (Object.hasOwn(NAMED, low)) {
    const vk = NAMED[low]!;
    const canon: Record<number, string> = { 0x0d: "enter", 0x1b: "escape", 0x08: "backspace", 0x2e: "delete", 0x21: "pageup", 0x22: "pagedown", 0x20: "space" };
    return { vk, name: canon[vk] ?? low };
  }
  const f = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(low);
  if (f) return { vk: 0x6f + Number(f[1]), name: low };
  if (/^[a-z]$/i.test(k)) return { vk: low.toUpperCase().charCodeAt(0), name: low };
  if (/^[0-9]$/.test(k)) return { vk: k.charCodeAt(0), name: k };
  if ([...k].length === 1) return { vk: -k.codePointAt(0)!, name: k };
  throw new Error(`Unknown key "${k}". Use names like ctrl, alt, shift, win, enter, tab, escape, backspace, delete, home, end, pageup, pagedown, up, down, left, right, f1-f24, or a single character.`);
}

/** Split "ctrl+shift+t" (and "ctrl++", "ctrl+plus") into keys. Throws on an unknown or empty key. */
export function parseCombo(text: string): ParsedCombo {
  const s = String(text ?? "").trim();
  if (!s) throw new Error("No key given.");
  if (s.length > 60) throw new Error("That's not one key combination. Use type for text.");
  // "+" on its own at the end is the plus key: "ctrl++" → ["ctrl", "+"].
  const parts = s === "+" ? ["+"] : s.endsWith("++") ? [...s.slice(0, -2).split("+"), "+"] : s.split(/\s*\+\s*/);
  if (parts.some((p) => !p.trim())) throw new Error(`"${s}" isn't a key combination like ctrl+s.`);
  const keys = parts.map(keyName);
  // Modifiers first, then the rest in the order given.
  const mods = keys.filter((k) => k.name in { ctrl: 1, alt: 1, shift: 1, win: 1 });
  const rest = keys.filter((k) => !(k.name in { ctrl: 1, alt: 1, shift: 1, win: 1 }));
  const ordered = [...mods, ...rest];
  return { vks: ordered.map((k) => k.vk), names: ordered.map((k) => k.name) };
}

/** Why the agent may not send this combination, or null. */
export function refusedCombo(c: ParsedCombo): string | null {
  const has = (n: string) => c.names.includes(n);
  if (has("ctrl") && has("alt") && (has("end") || has("delete"))) return `${has("end") ? STOP_KEY : "Ctrl+Alt+Delete"} is the user's own key; I never press it.`;
  // By the keys held, not the names given: "win+l+l" and "lwin+rwin+l" hold Win and L just the same.
  if (has("win") && has("l") && new Set(c.names).size === 2) return "Win+L locks the PC and shuts the user out; I don't press it.";
  return null;
}

/** "ctrl+shift+t" as the user would write it: "Ctrl+Shift+T". */
export function comboLabel(c: ParsedCombo): string {
  return c.names.map((n) => (n.length === 1 ? n.toUpperCase() : n.charAt(0).toUpperCase() + n.slice(1))).join("+");
}
