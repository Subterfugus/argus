/**
 * The tools the Android app advertises (android/.../tools/PhoneTools.kt `specs`), as the PC receives them.
 * Used by tests and scripts/call-routing-eval.ts to build the tool list the model really sees with phones
 * connected. Keep in step with PhoneTools.kt (tests pin the call-related parts).
 */
import type { JsonSchema, Risk, ToolSpec } from "@jarvis/protocol";

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const num = (description: string): JsonSchema => ({ type: "number", description });
const enumStr = (description: string, ...values: string[]): JsonSchema => ({ type: "string", description, enum: values });

function spec(name: string, description: string, risk: Risk, props: Record<string, JsonSchema> = {}, required?: string[]): ToolSpec {
  return { name, description, risk, parameters: { type: "object", properties: props, ...(required ? { required } : {}) } };
}

export const PHONE_TOOL_SPECS: ToolSpec[] = [
  spec("phone_set_alarm", "Set an alarm on the user's phone (Android clock app).", "safe", { hour: int("Hour of day, 0-23 (24-hour clock)."), minute: int("Minute, 0-59."), label: str("Optional alarm label.") }, ["hour", "minute"]),
  spec("phone_set_timer", "Start a countdown timer on the user's phone. Give the length with any combination of hours/minutes/seconds.", "safe", {
    hours: num("Hours."),
    minutes: num("Minutes."),
    seconds: num("Seconds."),
    label: str('Optional timer label, e.g. "Pasta".'),
  }),
  spec(
    "phone_call",
    "Dial a phone number or contact on the user's phone and hand the call to the USER, who talks on it themselves; Argus says nothing on this call. " +
      'Only for "call X for me" / "I want to talk to X". If you should say, ask or tell the person anything, use call_and_talk instead.',
    "risky",
    { contact: str('A contact name as the user said it ("Mom", "Alex") or any phone number, e.g. "415-555-0123".') },
    ["contact"],
  ),
  spec("phone_send_sms", "Send an SMS text message from the user's phone.", "dangerous", { contact: str("Recipient contact name (fuzzy matched) or phone number."), message: str("The exact message text to send.") }, ["contact", "message"]),
  spec("phone_open_app", "Open an app on the user's phone by name (fuzzy matched against installed apps).", "safe", { name: str('App name, e.g. "Spotify", "Google Maps", "camera".') }, ["name"]),
  spec("phone_flashlight", "Turn the phone's flashlight on, off, or toggle it.", "safe", { state: enumStr("Desired state.", "on", "off", "toggle") }, ["state"]),
  spec("phone_battery", "Get the phone's battery level and charging state.", "safe"),
  spec("phone_notifications", "Summarize the phone's recent notifications (app, title, text, age).", "safe", { limit: int("Maximum notifications to include (default 8).") }),
  spec("phone_messages", "Recent messages (texts, picked chat apps), newest first, with how to reply. No from = only new ones.", "safe", {
    from: str("Person or group."),
    limit: int("Max (default 5)."),
  }),
  spec("phone_reply", "Reply in a chat app conversation phone_messages listed (texts: phone_send_sms).", "dangerous", {
    to: str("Person or group, as phone_messages named it."),
    app: str("App name."),
    message: str("Exact reply text."),
  }, ["to", "app", "message"]),
  spec("phone_dnd", "Turn Do Not Disturb on the phone on or off.", "safe", { state: enumStr("Desired state.", "on", "off") }, ["state"]),
  spec("phone_media_control", "Control media playing on the phone (Spotify, YouTube, podcasts…) or its media volume.", "safe", {
    action: enumStr("Media action.", "play", "pause", "toggle", "next", "previous", "volume_up", "volume_down", "mute"),
  }, ["action"]),
  spec("phone_find", "Ring the phone loudly (even on silent) so the user can find it. phone_find_stop stops the ringing.", "safe", { seconds: int("How long to ring, 5-120 (default 30).") }),
  spec("phone_find_stop", 'Stop the phone ringing that phone_find started ("stop ringing", "found it"). Also clears its notification.', "safe"),
  spec(
    "phone_location",
    "Get the phone's current location: latitude/longitude, accuracy in metres, provider, fix age and the street address. " +
      "Uses GPS-level precision when the user granted precise location; if only approximate location is granted the result says so and explains how to enable precise.",
    "safe",
  ),
  spec("phone_navigate", "Open Google Maps (or the phone's default maps app) with directions to a destination, or a search for it.", "safe", {
    destination: str('Where to go: an address, place name or "lat,lon", e.g. "Eiffel Tower" or "nearest gas station".'),
    mode: enumStr("Travel mode for directions (default drive).", "drive", "walk", "transit", "bike"),
    search_only: { type: "boolean", description: "true = just show the place / search results on the map instead of starting directions." },
  }, ["destination"]),
  spec("phone_open_url", "Open an http(s) web page in the phone's browser.", "safe", { url: str("The full http:// or https:// URL.") }, ["url"]),
  spec(
    "phone_shell",
    "Run a shell command on the user's Android phone with `sh -c` (toybox/mksh) and return its exit code and output (stdout+stderr, last ~8000 characters). " +
      "It runs inside the Argus app sandbox as the app's own Linux user: NO root and NO adb-shell privileges. " +
      "Works: getprop, date, uptime, df, ps (own processes), ls/cat of world- or app-readable paths (/proc/cpuinfo, /proc/meminfo, /system/build.prop, the app's files dir), ping, ip/ifconfig (partly), toybox utilities. " +
      "Mostly blocked: pm, am, cmd, settings put, dumpsys, input, screencap, svc, reading other apps' data or /sdcard without permission. " +
      "Non-interactive (stdin is empty); default working dir is the app's private files dir. Prefer the dedicated phone_* tools when one fits.",
    "dangerous",
    {
      command: str("Shell command or short script to run with sh -c."),
      timeout_seconds: int("Kill after this many seconds (default 20, max 120)."),
      working_dir: str("Optional working directory: absolute path, or relative to the app's files dir."),
    },
    ["command"],
  ),
  spec("phone_callbridge_lookup", "Calls for me (PC call engine only): resolve a contact name or number to the number to dial.", "safe", { contact: str("Contact name or phone number.") }, ["contact"]),
  spec("phone_callbridge_check", "Calls for me (PC call engine only): permissions, call state and Bluetooth call-audio devices.", "safe"),
  spec("phone_callbridge_dial", "Calls for me (PC call engine only): place an approved call. Refuses emergency, short and special numbers.", "dangerous", { number: str("The number to dial.") }, ["number"]),
  spec("phone_callbridge_hangup", "Calls for me (PC call engine only): end the current call.", "safe"),
  spec("phone_callbridge_status", "Calls for me (PC call engine only): is the phone idle, ringing or on a call.", "safe"),
  spec(
    "phone_core_place",
    "Place reminders and parking (PC only): location permission and a fix (status), or save the parking spot (park).",
    "safe",
    { action: enumStr("status or park.", "status", "park"), note: str('park: e.g. "level 3, row F".') },
    ["action"],
  ),
  spec(
    "phone_core_alarm",
    "Phone alarms (PC only): cancel an alarm in the clock app, or stop the timers Argus started.",
    "safe",
    {
      action: enumStr("cancel (an alarm) or cancel_timer.", "cancel", "cancel_timer"),
      hour: int("cancel: the alarm's hour, 0-23 (24-hour clock)."),
      minute: int("cancel: the alarm's minute, 0-59."),
      label: str("cancel: the alarm's label, used when no time is given."),
      repeating: { type: "boolean", description: "cancel: true when the alarm repeats (the clock app's alarm list is opened instead)." },
    },
    ["action"],
  ),
];

/** The phone_call spec as the app shipped it in 1.4.0 (before the routing fix), for the eval's "before" run. */
export const PHONE_CALL_140: ToolSpec = spec(
  "phone_call",
  "Place a phone call from the user's phone to a contact name (fuzzy matched) or a phone number.",
  "risky",
  { contact: str('Contact name as the user said it ("Mom", "Alex") or a phone number.') },
  ["contact"],
);
