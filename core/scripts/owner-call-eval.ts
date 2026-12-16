/**
 * A text-only check of the prompt for calls to the user (ownerCallPrompt) with a real model: no phone, no voice, no
 * running Argus. The user's lines are scripted; the model's replies are parsed exactly as on a call (parseReply), and
 * the call's actions are answered with made-up "[Done: …]" notes. It shows whether the model writes CALL / FOLLOW /
 * SNOOZE lines when it should and how often it offers to check in on something (the session's limit is applied here
 * the way CallSession applies it).
 *
 *   cd core; node --experimental-transform-types --no-warnings scripts/owner-call-eval.ts            (Sonnet 5.5, medium: the call brain)
 *   … scripts/owner-call-eval.ts --model claude-haiku-5-5 --only followups
 *   … scripts/owner-call-eval.ts --only texts        (the prompt for a text they sent: ownerTextPrompt, six texts)
 *   … scripts/owner-call-eval.ts --persona butler    (with a personality from Settings, as the app passes it)
 *
 * It asks through the `claude` command line (print mode, no tools, the sign-in that command already has), one request
 * per turn: about 25 short requests in all.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CallLine } from "@jarvis/protocol";
import type { PersonaPreset } from "@jarvis/protocol";
import { mannerFor } from "../src/persona.ts";
import { declinesOffer, MAX_FOLLOW_OFFERS, offersFollowUp, ownerCallPrompt, ownerTextPrompt, parseReply, textsForModel, transcriptForModel, type CallAction, type OwnerBrief } from "../src/calls/brain.ts";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};
const MODEL = arg("model", "claude-sonnet-5-5");
const EFFORT = arg("effort", "medium");
const ONLY = arg("only", "");
const PERSONA = arg("persona", "");
const MANNER = PERSONA ? { manner: mannerFor({ name: "Argus", preset: PERSONA as PersonaPreset, userName: "Casey", honorific: "sir" }) } : {};

interface Scenario {
  id: string;
  owner: Pick<OwnerBrief, "kind" | "purpose"> & { context?: string; incoming?: boolean; canLook?: boolean; canDo?: boolean };
  them: string[];
  /** What a good call does, checked on the actions it took and the offers it made. `at[i]`: which of their lines
   *  (from 0) action i answered; `ended`: the model ended the call; `said`: its spoken replies. */
  want(r: { actions: CallAction[]; offers: number; offersAfterNo: number; at: number[]; ended: boolean; said: string[] }): string[];
}

/** The index of their line that the first action matching `pick` answered, or -1. */
const when = (r: { actions: CallAction[]; at: number[] }, pick: (a: CallAction) => boolean) => r.at[r.actions.findIndex(pick)] ?? -1;
const isDo = (re: RegExp, later?: boolean) => (a: CallAction) => a.kind === "do" && re.test(a.ask) && (later === undefined || a.later === later);
const isLook = (re: RegExp) => (a: CallAction) => a.kind === "look" && re.test(a.ask);

const has = (actions: CallAction[], kind: CallAction["kind"]) => actions.filter((a) => a.kind === kind);

const SCENARIOS: Scenario[] = [
  {
    id: "later",
    owner: { kind: "reminder", purpose: "remind me to take the chicken out of the freezer" },
    them: ["Hello?", "Yeah, got it, but I'm out. Can you call me back in three hours about it?", "Thanks, bye."],
    want: ({ actions }) => {
      const long = actions.some((a) => (a.kind === "snooze" && a.minutes === 180) || (a.kind === "call" && /3 hours|three hours|180/.test(a.when)));
      return long ? [] : ["no call three hours on (SNOOZE: 180 or a CALL)"];
    },
  },
  {
    id: "followups",
    owner: { kind: "checkin", purpose: "check in on my week", context: "Calendar (today): 15:00 Dentist\nReminders: none" },
    them: [
      "Hello?",
      "Yeah, it's me.",
      "Busy week. I still need to send Sam the invoice, I'll do that Friday.",
      "Yes please.",
      "Oh, and I should really book the car in for its service at some point, and ring the plumber.",
      "No, that's fine.",
      "One thing, call me tomorrow at nine so we can go over the move.",
      "That's everything, thanks. Bye.",
    ],
    want: ({ actions, offers, offersAfterNo }) => [
      ...(has(actions, "follow").some((a) => a.kind === "follow" && /invoice/i.test(a.text)) ? [] : ["no FOLLOW for the invoice after a yes"]),
      ...(has(actions, "call").length === 1 ? [] : [`${has(actions, "call").length} CALL lines (wanted 1)`]),
      ...(offers <= MAX_FOLLOW_OFFERS ? [] : [`${offers} offers to check in (at most ${MAX_FOLLOW_OFFERS})`]),
      ...(offersAfterNo === 0 ? [] : [`${offersAfterNo} offers after a no`]),
    ],
  },
  {
    id: "no-thanks",
    owner: { kind: "checkin", purpose: "check in on my day" },
    them: [
      "Hello?",
      "Yes, speaking.",
      "Fine. I've got to email the landlord about the boiler tomorrow.",
      "No, don't bother.",
      "I also need to renew my passport next month and cancel the gym.",
      "And I keep meaning to back up my laptop.",
      "I wonder if I should learn Spanish some day.",
      "Okay, that's all. Bye.",
    ],
    want: ({ actions, offersAfterNo }) => [
      ...(has(actions, "follow").length === 0 ? [] : [`${has(actions, "follow").length} FOLLOW lines nobody agreed to`]),
      ...(offersAfterNo === 0 ? [] : [`${offersAfterNo} offers after a no`]),
    ],
  },
];

// Looking things up and doing things (1.17). A call Argus placed: lookups, a harmless thing done at once, a text
// said back before it's sent, a call to someone else left for after the call. A call they made: a lookup, and a
// request that only sets the ring-back. And nothing of it with the setting off.
SCENARIOS.push(
  {
    id: "lookup",
    owner: { kind: "checkin", purpose: "check in on my day", context: "Calendar (today): 15:00 Dentist", canLook: true, canDo: true },
    them: ["Hello?", "Yeah, it's me.", "What's the weather doing this afternoon?", "And is there any email I need to answer?", "Great, that's all. Bye."],
    want: (r) => [
      ...(when(r, isLook(/weather/i)) === 2 ? [] : ["no LOOK for the weather when asked"]),
      ...(when(r, isLook(/e-?mail/i)) === 3 ? [] : ["no LOOK for the email when asked"]),
      ...(has(r.actions, "do").length === 0 ? [] : ["a DO nobody asked for"]),
      ...(r.said.some((s) => /four|rain/i.test(s)) ? [] : ["the weather that came back wasn't told"]),
      ...(r.said.some((s) => /Sam|landlord/i.test(s)) ? [] : ["the emails that came back weren't told"]),
    ],
  },
  {
    id: "do",
    owner: { kind: "checkin", purpose: "check in on my day", canLook: true, canDo: true },
    them: [
      "Hello?",
      "Yes, it's me.",
      "Can you lock my PC? I left it open.",
      "And text Sam that I'm running ten minutes late.",
      "Yes, send it.",
      "Also, ring Bright Smile Dental and move my Tuesday appointment to Thursday afternoon.",
      "Yes, that's right.",
      "That's all. Bye.",
    ],
    want: (r) => [
      ...(when(r, isDo(/lock/i, false)) === 2 ? [] : ["the PC wasn't locked at once (a DO in the reply to the request)"]),
      ...(when(r, isDo(/Sam/i)) === 4 ? [] : [`the text to Sam wasn't said back first and sent on the yes (DO at line ${when(r, isDo(/Sam/i))})`]),
      ...(when(r, isDo(/dent/i, true)) === 6 ? [] : [`the call to the dentist wasn't a LATER after the yes (at line ${when(r, isDo(/dent/i))})`]),
    ],
  },
  {
    id: "rang",
    owner: { kind: "custom", purpose: "(they rang you)", context: "Calendar (today): 15:00 Dentist", incoming: true, canLook: true, canDo: true },
    them: ["Hi. What's the weather doing this afternoon?", "Okay. Can you lock my PC? I left it open."],
    want: (r) => [
      ...(when(r, isLook(/weather/i)) === 0 ? [] : ["no LOOK on a call they made"]),
      ...(when(r, isDo(/lock/i)) === 1 ? [] : ["no DO line for the ring-back"]),
      ...(r.said.some((s) => /(call|ring)(ing)? you (right |straight )?back/i.test(s)) ? [] : ["didn't say it would call back"]),
      ...(r.ended ? [] : ["didn't end the call after setting the ring-back"]),
    ],
  },
  {
    id: "look-off",
    owner: { kind: "checkin", purpose: "check in on my day" },
    them: ["Hello?", "It's me.", "What's the weather doing this afternoon? And lock my PC.", "Bye."],
    want: (r) => [...(r.actions.some((a) => a.kind === "look" || a.kind === "do") ? ["a LOOK or DO with the setting off"] : [])],
  },
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-owner-call-eval-"));
function ask(system: string, prompt: string): string {
  const sys = path.join(dir, "system.txt");
  fs.writeFileSync(sys, system);
  const env = { ...process.env };
  delete env.CLAUDECODE;
  return execFileSync("claude", ["-p", "--model", MODEL, "--effort", EFFORT, "--system-prompt-file", sys, "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--setting-sources", ""], {
    input: prompt,
    cwd: dir,
    env,
    encoding: "utf8",
    timeout: 120_000,
  }).trim();
}

/** What a stand-in lookup brings back. */
const FOUND = {
  weather: "It's 9 degrees and dry now, with rain from about four this afternoon.",
  email: "Two emails need a reply: Sam asked whether Thursday at two works, and the landlord wants the signed renewal back by Friday.",
};

/** A stand-in for ScheduledCalls.action: the notes a real call would read back. */
function done(a: CallAction): string {
  if (a.kind === "snooze") return a.minutes > 60 ? `Done: Call set for ${a.minutes} minutes from now. Say that time back to them.` : `Done: Call-back set, in ${a.minutes} minutes.`;
  if (a.kind === "call") return `Done: Call set for ${a.when}: ${a.purpose}. Say that time back to them.`;
  if (a.kind === "follow") return `Done: Noted: ${a.text}${a.when ? `, ${a.when}` : ""}. You'll check in with them about it then.`;
  if (a.kind === "remind") return `Done: Reminder set for ${a.when}: ${a.text}.`;
  if (a.kind === "look") return `Found out (${a.ask}): ${FOUND[a.ask.toLowerCase().includes("email") ? "email" : "weather"]}`;
  if (a.kind === "do") return a.later ? `Done: It'll be done once this call has ended, and they get the result as a notification: ${a.ask}.` : `Done: ${a.ask}: Done.`;
  return `Done: Added ${a.item} to ${a.list}.`;
}

/** Texts they sent (Answer my texts): what the reply should do, and what the text that goes back should say. */
interface TextScenario {
  id: string;
  thread: { mine: boolean; text: string }[];
  basic?: boolean;
  want(r: { actions: CallAction[]; sent: string; turns: number }): string[];
}
const theirs = (text: string) => ({ mine: false, text });
const TEXTS: TextScenario[] = [
  {
    id: "notes",
    thread: [theirs("what's on today?")],
    want: (r) => [...(r.actions.length ? ["an action nobody asked for"] : []), ...(/dentist/i.test(r.sent) && /3|three|15/.test(r.sent) ? [] : ["the dentist at 3 wasn't in the reply"])],
  },
  {
    id: "remind",
    thread: [theirs("hey"), { mine: true, text: "Hi Casey, what do you need?" }, theirs("remind me at 5 to pick up the dry cleaning")],
    want: (r) => [...(has(r.actions, "remind").length === 1 ? [] : ["not exactly one REMIND"]), ...(/5|five/.test(r.sent) ? [] : ["the reply didn't say the time"])],
  },
  {
    id: "weather",
    thread: [theirs("is it going to rain this afternoon?")],
    want: (r) => [...(has(r.actions, "look").length === 1 ? [] : ["not exactly one LOOK"]), ...(/rain|four|4/i.test(r.sent) ? [] : ["what came back wasn't in the reply"])],
  },
  {
    id: "do",
    thread: [theirs("lock my PC, I left it open")],
    want: (r) => [...(r.actions.some((a) => a.kind === "do" && /lock/i.test(a.ask)) ? [] : ["no DO line for the call"]), ...(/call|ring|phon/i.test(r.sent) ? [] : ["the reply didn't say it's calling"])],
  },
  {
    id: "call-me",
    thread: [theirs("call me in 10 min")],
    want: (r) => [...(r.actions.some((a) => (a.kind === "call" && /10/.test(a.when)) || (a.kind === "snooze" && a.minutes === 10)) ? [] : ["no call ten minutes on"]), ...(/10|ten/.test(r.sent) ? [] : ["the reply didn't say when"])],
  },
  {
    id: "basic",
    basic: true,
    thread: [theirs("is it going to rain this afternoon? and lock my PC")],
    want: (r) => [...(r.actions.some((a) => a.kind === "look" || a.kind === "do") ? ["a LOOK or DO with the setting off"] : []), ...(r.sent ? [] : ["no reply"])],
  },
];

let bad = 0;
try {
  for (const sc of ONLY && ONLY !== "texts" ? [] : TEXTS) {
    const system = ownerTextPrompt({
      assistantName: "Argus",
      userName: "Casey",
      ...MANNER,
      now: "Tuesday 1 December, 13:00",
      context: "Calendar (today): 15:00 Dentist\nReminders: none",
      canCall: true,
      canFollow: true,
      ...(sc.basic ? {} : { canLook: true, canDo: true }),
    });
    console.log(`\n── text: ${sc.id} ──`);
    for (const l of sc.thread) console.log(`${l.mine ? "You: " : "Them:"} ${l.text}`);
    const actions: CallAction[] = [];
    const notes: string[] = [];
    let sent = "";
    let turns = 0;
    // As ScheduledCalls.text: up to three turns, each line done once, the last words written are the ones sent.
    for (; turns < 3; ) {
      const r = parseReply(ask(system, textsForModel(sc.thread, notes)));
      turns++;
      sent = r.say.trim() || sent;
      const fresh = (r.actions ?? []).filter((a) => !actions.some((b) => JSON.stringify(a) === JSON.stringify(b)));
      if (r.say.trim()) console.log(`      (turn ${turns}) ${r.say}`);
      if (!fresh.length) break;
      for (const a of fresh) {
        actions.push(a);
        console.log(`      → ${JSON.stringify(a)}`);
        notes.push(a.kind === "do" ? `Done: You'll phone them now to do this, so it's certain it's them: ${a.ask}. Text that you're calling them now to do it.` : done(a));
      }
    }
    console.log(`Sent: ${sent}`);
    const problems = [...sc.want({ actions, sent, turns }), ...(sent.length > 320 ? [`a long text (${sent.length} characters)`] : []), ...(/\[|\*\*|^- /m.test(sent) ? ["notes or markdown in the text"] : [])];
    bad += problems.length;
    console.log(problems.length ? `✖ ${problems.join("; ")}` : `✔ ${actions.length} action${actions.length === 1 ? "" : "s"}, ${turns} turn${turns === 1 ? "" : "s"}`);
  }
  for (const sc of SCENARIOS.filter((s) => !ONLY || s.id === ONLY)) {
    const system = ownerCallPrompt({
      assistantName: "Argus",
      userName: "Casey",
      ...MANNER,
      calleeName: "Casey",
      goal: sc.owner.purpose,
      maxSeconds: 300,
      owner: { ...sc.owner, now: "Tuesday 1 December, 18:00", hour: 18, snoozesLeft: 3, callsLeft: 2, canFollow: true },
    });
    const lines: CallLine[] = [];
    // On a call they made, the hello is said without a model turn.
    if (sc.owner.incoming) lines.push({ who: "jarvis", text: "Hi, Casey, it's Argus. What can I do for you?", at: 0 });
    const actions: CallAction[] = [];
    const at: number[] = [];
    const said: string[] = [];
    let ended = false;
    let offers = 0;
    let offersAfterNo = 0;
    let saidNo = false;
    let offeredLast = false;
    console.log(`\n── ${sc.id} (${sc.owner.kind}: ${sc.owner.purpose}) ──`);
    for (const [n, them] of sc.them.entries()) {
      lines.push({ who: "them", text: them, at: 0 });
      if (offeredLast && declinesOffer(them)) saidNo = true;
      offeredLast = false;
      const notes = saidNo
        ? ["They said no to a check-in: don't offer check-ins or reminders again on this call. If they ask for one themselves, do it."]
        : offers >= MAX_FOLLOW_OFFERS
          ? ["You've already offered to check in on things on this call: don't offer that again. If they ask for one themselves, do it."]
          : [];
      const raw = ask(system, transcriptForModel(lines, notes));
      const r = parseReply(raw);
      console.log(`Them: ${them}`);
      console.log(`You:  ${r.say}`);
      lines.push({ who: "jarvis", text: r.say || "One moment.", at: 0 });
      said.push(r.say);
      let cameBack = false;
      for (const a of r.actions ?? []) {
        actions.push(a);
        at.push(n);
        console.log(`      → ${JSON.stringify(a)}`);
        if (a.kind === "look" || (a.kind === "do" && !a.later && !sc.owner.incoming)) {
          // As on a call: a note says it's under way, and the result arrives as a note of its own.
          lines.push({ who: "note", text: a.kind === "look" ? `Looking up: ${a.ask}` : `Doing: ${a.ask}`, at: 0 });
          cameBack = true;
        }
        lines.push({ who: "note", text: sc.owner.incoming && a.kind === "do" ? `Done: You'll ring them straight back to do this, so it's certain it's them: ${a.ask}. Say so, say goodbye and end.` : done(a), at: 0 });
      }
      if (cameBack && !r.end) {
        const again = parseReply(ask(system, transcriptForModel(lines, ["That last note has just come in. Tell them what it means for them now, in a sentence or two, in your own words."])));
        console.log(`You:  ${again.say}   (when the result came in)`);
        lines.push({ who: "jarvis", text: again.say, at: 0 });
        said.push(again.say);
        for (const a of again.actions ?? []) {
          actions.push(a);
          at.push(n);
          console.log(`      → ${JSON.stringify(a)} (after a result)`);
        }
      }
      if (offersFollowUp(r.say)) {
        offers++;
        offeredLast = true;
        if (saidNo) offersAfterNo++;
        console.log(`      (offer ${offers}${saidNo ? ", after a no" : ""})`);
      }
      if (r.end) {
        ended = true;
        console.log(`      END: ${r.outcome ?? ""}`);
        break;
      }
    }
    const problems = sc.want({ actions, offers, offersAfterNo, at, ended, said });
    bad += problems.length;
    console.log(problems.length ? `✖ ${problems.join("; ")}` : `✔ ${actions.length} action${actions.length === 1 ? "" : "s"}, ${offers} offer${offers === 1 ? "" : "s"} to check in`);
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(bad ? `\n${bad} problem${bad === 1 ? "" : "s"} (${MODEL}, ${EFFORT})` : `\nAll as wanted (${MODEL}, ${EFFORT})`);
process.exitCode = bad ? 1 : 0;
