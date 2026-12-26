/**
 * What Settings has, without the pages themselves: its sections (grouped for the nav), and the individual settings
 * worth finding by name. Settings' nav and search box and the command palette (Ctrl+K) all read this, so a section
 * or setting added here is findable everywhere. Labels match the rows on the pages (jumping to one scrolls to it).
 */
import { AppWindow, AudioLines, BellRing, BookOpen, Bot, CalendarDays, DatabaseBackup, FolderSearch, Gauge, Globe, Keyboard, KeyRound, Lightbulb, Mail, MapPin, Megaphone, Mic2, MonitorCog, Palette, PhoneCall, ShieldCheck, Wallet } from "lucide-react";

export type SettingsGroup = "You" | "Voice & notices" | "Brains & accounts" | "Your files" | "Safety & this PC";

export interface SettingsSectionMeta {
  id: string;
  label: string;
  group: SettingsGroup;
  icon: typeof Bot;
  /** Words people may search for that aren't in the label. */
  keywords: string;
  /** This PC's own settings even on a PC connected to a main PC (its mic, speakers, hotkeys); the rest are the main PC's. */
  here?: boolean;
}

/** In nav order: grouped, then within a group by how often they're needed. */
export const SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  { id: "persona", label: "Personality", group: "You", icon: Bot, keywords: "persona name butler honorific assistant style character" },
  { id: "appearance", label: "Appearance", group: "You", icon: Palette, keywords: "theme colour color sphere orb look dark mode light background wallpaper" },
  { id: "location", label: "Location & units", group: "You", icon: MapPin, keywords: "weather city town metric imperial celsius fahrenheit" },
  { id: "voice", label: "Voice", group: "Voice & notices", icon: AudioLines, keywords: "speaking wake word google echo fact-check talk over always listening" },
  { id: "audio", label: "Microphone & speakers", group: "Voice & notices", icon: Mic2, keywords: "mic input output device sound level", here: true },
  { id: "notifications", label: "Briefing & reminders", group: "Voice & notices", icon: BellRing, keywords: "announce speak quiet hours night briefing morning news topics interests follow" },
  { id: "notices", label: "Speaking up", group: "Voice & notices", icon: Megaphone, keywords: "notices notifications leave time deliveries digest phone apps muted coding agents t3" },
  { id: "models", label: "Models", group: "Brains & accounts", icon: Gauge, keywords: "brain claude codex local gpu qwen ollama accounts api key effort gaming" },
  { id: "mail", label: "Email & calendars", group: "Brains & accounts", icon: Mail, keywords: "gmail outlook google microsoft mail inbox rules working hours oauth client" },
  { id: "browser", label: "Browser", group: "Brains & accounts", icon: AppWindow, keywords: "built-in in-app browser web tabs sign in take over hand back sites edge webview" },
  { id: "chrome", label: "Argus's Chrome", group: "Brains & accounts", icon: Globe, keywords: "browser chrome web sites sign in tabs browser agent profile shortcut research" },
  { id: "passwords", label: "Passwords", group: "Brains & accounts", icon: KeyRound, keywords: "saved logins proton pass sign in password vault 2fa one-time code totp always ok lock" },
  { id: "calendar", label: "Linked calendars", group: "Brains & accounts", icon: CalendarDays, keywords: "canvas ical ics webcal school deadlines feeds subscribe" },
  { id: "calls", label: "Calls for me", group: "Brains & accounts", icon: PhoneCall, keywords: "phone call google voice number wake-up scheduled" },
  { id: "money", label: "Money & my details", group: "Brains & accounts", icon: Wallet, keywords: "bank card spending receipts forms details currency" },
  { id: "files", label: "My files", group: "Your files", icon: FolderSearch, keywords: "folders documents search index pdf" },
  { id: "study", label: "Study", group: "Your files", icon: BookOpen, keywords: "flashcards decks quiz learn" },
  { id: "backups", label: "Backups", group: "Your files", icon: DatabaseBackup, keywords: "restore database copy" },
  { id: "autonomy", label: "Autonomy", group: "Safety & this PC", icon: ShieldCheck, keywords: "permission permissions confirm approve ask phone trust pcs grants" },
  { id: "shortcuts", label: "Shortcuts", group: "Safety & this PC", icon: Keyboard, keywords: "hotkey keyboard push to talk overlay keys", here: true },
  { id: "lights", label: "Lights", group: "Safety & this PC", icon: Lightbulb, keywords: "aidot bulbs smart home lamp presets" },
  { id: "system", label: "System", group: "Safety & this PC", icon: MonitorCog, keywords: "startup login remote access brave search logs about version core role" },
];

export interface SettingEntry {
  section: string;
  /** The row's label on the page (used to scroll to it). */
  label: string;
  keywords?: string;
}

/** Single settings people look for by name. */
export const SETTING_ENTRIES: SettingEntry[] = [
  { section: "persona", label: "How it talks", keywords: "personality persona style preset butler" },
  { section: "persona", label: "Assistant name" },
  { section: "persona", label: "Your name" },
  { section: "persona", label: "Honorific", keywords: "sir madam" },
  { section: "appearance", label: "Theme", keywords: "eclipse original 3d look colour color orb sphere" },
  { section: "location", label: "Location", keywords: "city weather" },
  { section: "location", label: "Measurement", keywords: "units metric imperial" },
  { section: "voice", label: "Wake word", keywords: "hey argus" },
  { section: "voice", label: "Wake word options" },
  { section: "voice", label: "Wake word sensitivity", keywords: "false wakes tv" },
  { section: "voice", label: "Double-check the wake word" },
  { section: "voice", label: "Keep listening after a reply", keywords: "follow up conversation" },
  { section: "voice", label: "Advanced voice settings" },
  { section: "voice", label: "Sounds", keywords: "tones earcons" },
  { section: "voice", label: "Speaking voice", keywords: "google accent sample preview chirp" },
  { section: "voice", label: "Speak replies", keywords: "read aloud" },
  { section: "voice", label: "Echo cancellation", keywords: "aec speakers" },
  { section: "voice", label: "Talk over Argus", keywords: "interrupt barge in" },
  { section: "voice", label: "Speaker profile", keywords: "learn forget identify voice speaker recognition" },
  { section: "voice", label: "Voice diagnostics", keywords: "response time latency timings statistics" },
  { section: "voice", label: "Always listening", keywords: "always on continuous conversation no wake word hold the eclipse keep listening listen without the wake word" },
  { section: "voice", label: "Stop by itself", keywords: "always listening auto off timeout silence" },
  { section: "voice", label: "Live fact-check" },
  { section: "voice", label: "Speech rate", keywords: "speed" },
  { section: "voice", label: "Text-to-Speech API key", keywords: "google voice key chirp tts" },
  { section: "audio", label: "Input device", keywords: "microphone mic disconnected cable" },
  { section: "audio", label: "Input level", keywords: "test mic microphone volume signal" },
  { section: "audio", label: "If the mic disconnects", keywords: "backup fallback microphone system default" },
  { section: "audio", label: "Output device", keywords: "speakers headphones" },
  { section: "audio", label: "Test speakers", keywords: "play test sound headphones" },
  { section: "notifications", label: "Say it out loud", keywords: "announce reminders speak" },
  { section: "notifications", label: "Use quiet hours", keywords: "night do not disturb" },
  { section: "notifications", label: "Brief me when I sit down", keywords: "morning briefing auto" },
  { section: "notifications", label: "Length", keywords: "briefing short detailed" },
  { section: "notifications", label: "Follow a topic", keywords: "news interests" },
  { section: "notices", label: "When to leave", keywords: "travel leave time" },
  { section: "notices", label: "Deliveries", keywords: "packages" },
  { section: "notices", label: "Phone digest", keywords: "messages texts" },
  { section: "notices", label: "Coding agents", keywords: "t3 code agent finished waiting needs you notifications turn off mute claude codex" },
  { section: "notices", label: "Email and meetings", keywords: "mail notices notifications turn off mute calendar clash" },
  { section: "notices", label: "Watchers", keywords: "price news package flight notices notifications turn off mute" },
  { section: "notices", label: "This PC's health", keywords: "disk updates system monitor notices notifications turn off mute" },
  { section: "models", label: "Default model", keywords: "brain" },
  { section: "models", label: "Models by task", keywords: "routing effort browser email homework terra astra backup" },
  { section: "models", label: "Thinking effort", keywords: "effort reasoning" },
  { section: "models", label: "Fast model" },
  { section: "models", label: "Gaming mode", keywords: "gpu cpu games" },
  { section: "models", label: "Unload when idle", keywords: "vram memory" },
  { section: "models", label: "Ollama helpers" },
  { section: "mail", label: "Sort new mail", keywords: "triage" },
  { section: "mail", label: "Working hours" },
  { section: "browser", label: "Use the built-in browser", keywords: "in-app browser chrome instead switch" },
  { section: "browser", label: "Browser page", keywords: "open browser tabs window" },
  { section: "chrome", label: "Status", keywords: "open chrome browser show running tabs" },
  { section: "chrome", label: "Desktop and Start menu", keywords: "chrome shortcuts taskbar launcher" },
  { section: "chrome", label: "Profile folder", keywords: "chrome browser data" },
  { section: "chrome", label: "Let research use this browser", keywords: "research errand background signed in sign-ins read pages look into" },
  { section: "chrome", label: "Never open for research", keywords: "research never open blocked sites webmail bank list" },
  { section: "passwords", label: "Add a login", keywords: "save login password username website add saved logins one-time code key authenticator" },
  { section: "passwords", label: "Proton Pass", keywords: "install sign in unlock lock pass-cli" },
  { section: "passwords", label: "Vault", keywords: "proton pass vault name argus jarvis" },
  { section: "passwords", label: "Lock by itself", keywords: "auto lock idle hours proton pass" },
  { section: "passwords", label: "Add a site", keywords: "always ok trusted sites sign in without asking" },
  { section: "files", label: "Another folder", keywords: "add folder index" },
  { section: "money", label: "Card and bank alerts from my phone", keywords: "phone intake" },
  { section: "money", label: "Receipts folder" },
  { section: "money", label: "Currency" },
  { section: "calls", label: "Let Argus make calls" },
  { section: "calls", label: "Your number", keywords: "my phone number" },
  { section: "calls", label: "When a reminder goes unanswered", keywords: "call me if i don't respond answer reminder phone always never" },
  { section: "calls", label: "Answer when I call", keywords: "call in incoming ring argus jarvis google voice number pick up phone" },
  { section: "calls", label: "Answer my texts", keywords: "text sms message texting argus jarvis google voice number reply" },
  { section: "calls", label: "On a call with you", keywords: "phone call look up do things lock pc text weather email ring back actions lookups" },
  { section: "calls", label: "Longest call" },
  { section: "shortcuts", label: "Show overlay", keywords: "hotkey alt+j" },
  { section: "shortcuts", label: "Push to talk", keywords: "hotkey ptt" },
  { section: "system", label: "Launch at login", keywords: "startup" },
  { section: "system", label: "Remote access", keywords: "phone network tailnet" },
  { section: "system", label: "Brave Search API key", keywords: "web search" },
  { section: "system", label: "Version", keywords: "about update" },
  { section: "autonomy", label: "Autonomy", keywords: "permission mode ask" },
  { section: "autonomy", label: "Let my phone approve PC actions" },
  { section: "autonomy", label: "Let my other PCs change settings", keywords: "laptop" },
  { section: "autonomy", label: "Moving your mouse and typing", keywords: "using your screen computer use mouse keyboard click type control apps stop banner" },
  { section: "shortcuts", label: "Stop Argus using your screen", keywords: "computer use stop key ctrl+alt+end" },
];

export const sectionById = (id: string) => SETTINGS_SECTIONS.find((s) => s.id === id);

/** Subsequence match with a bonus for word starts and contiguous runs; 0 = no match. */
export function matchScore(query: string, text: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 100 - direct + (direct === 0 || t[direct - 1] === " " ? 40 : 0);
  let qi = 0;
  let s = 0;
  let run = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      run++;
      s += 1 + run + (i === 0 || t[i - 1] === " " ? 3 : 0);
      qi++;
    } else run = 0;
  }
  return qi === q.length ? s : 0;
}

export interface SettingsHit {
  section: SettingsSectionMeta;
  /** A single setting on that page, or none (the section itself). */
  setting?: string;
  score: number;
}

/**
 * Sections and settings for a query, best first. Every word must appear (in the label or its keywords), so
 * "wake sens" finds "Wake word sensitivity". Fuzzy subsequence matches on the label count, a little less.
 */
export function searchSettings(query: string, limit = 12): SettingsHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const q = words.join(" ");
  const rate = (label: string, keywords = "") => {
    const hay = `${label} ${keywords}`.toLowerCase();
    if (words.every((w) => hay.includes(w))) return 60 + matchScore(q, label) + (label.toLowerCase().startsWith(words[0]!) ? 20 : 0);
    return matchScore(q, label) * 0.5;
  };
  const hits: SettingsHit[] = [];
  for (const s of SETTINGS_SECTIONS) {
    const score = rate(s.label, s.keywords);
    if (score > 0) hits.push({ section: s, score: score + 5 });
  }
  for (const e of SETTING_ENTRIES) {
    const section = sectionById(e.section);
    if (!section) continue;
    const score = rate(e.label, e.keywords);
    if (score > 0) hits.push({ section, setting: e.label, score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
