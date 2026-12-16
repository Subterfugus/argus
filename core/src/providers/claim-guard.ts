/**
 * Small local models sometimes say they did something without calling the tool that does it: the CPU fallback
 * (Qwen3.5-9B) answered "10-minute timer" with "Timer set." and no tool call in about half the runs, and the
 * personas say "I've logged this…". runLocalLoop holds the start of a reply back while no tool has been called
 * yet, and when the finished reply claims an action that one of the offered tools performs, it asks the model
 * once more (CLAIM_NUDGE) before anything is shown. English patterns only, kept strict so ordinary answers
 * ("The timer you set earlier has 3 minutes left", chit-chat) pass straight through.
 */

/** The corrective note sent (as a user turn: Qwen's template rejects a system message after the first) on a false claim. */
export const CLAIM_NUDGE = "[System note: You did not call a tool, so nothing was done. Call the right tool now, or say you can't. Don't apologise.]";

/**
 * The user's message is itself a reply to send ("Reply: sounds good", "tell her I'm 10 minutes out", "text him back
 * yes"): the tool that sends it, when one is offered. The 9B answered these in chat ("Sounds good!") with no call
 * and no claim, so claimedAction alone never caught them (2026-11-21).
 */
export function requestedReply(request: string, offered: Iterable<string>): string | null {
  if (!/^\W*(?:(?:ok(?:ay)?|yes|yeah|sure|and|then|please)\W+)*(?:reply|respond|answer (?:her|him|them)|write back|text (?:her|him|them) back|message (?:her|him|them) back|tell (?:her|him|them)\b)/i.test(request)) return null;
  const names = new Set(offered);
  return names.has("phone_reply") ? "phone_reply" : names.has("phone_send_sms") ? "phone_send_sms" : null;
}

/** How much of a reply is held back (characters, or two sentences) before it's clear it doesn't open with a claim. */
export const CLAIM_HOLD_CHARS = 160;

interface Kind {
  /** Words in the claim (or, for a bare "Done.", in the request) that say which kind of action it is. */
  words: RegExp;
  /** Offered tools that perform it. */
  tools: RegExp;
}

const KINDS: Kind[] = [
  { words: /\b(timers?|alarms?|countdowns?)\b/i, tools: /timer|alarm|remind/ },
  { words: /\b(remind(er|ers|ing)?|routines?)\b/i, tools: /remind|routine/ },
  { words: /\b(texts?|texted|messages?|messaged|sms|e-?mails?|e-?mailed|repl(?:y|ied))\b/i, tools: /sms|message|send|mail|reply/ },
  // Not `recall`: a question back about a call was once checked as a claim to have used memory (2026-12-03).
  { words: /\b(call|called|calling|dial(l)?ed|dial(l)?ing|rang|ring)\b/i, tools: /(?:^|_)call(?:_|$)/ },
  { words: /\b(logged|log|saved|save|stored|recorded|notes?)\b/i, tools: /remember|note|write_file|save/ },
  { words: /\b(lights?|lamps?|flashlight|torch|do not disturb|dnd)\b/i, tools: /light|flashlight|torch|dnd/ },
  { words: /\b(volume|mute|muted|unmuted|music|song|track|paused|resumed|skipped)\b/i, tools: /volume|media/ },
  { words: /\b(opened|launched|open|launch)\b/i, tools: /open|launch/ },
  { words: /\b(locked|lock)\b.*\b(pc|computer|screen)\b|\b(pc|computer)\b.*\b(asleep|to sleep)\b/i, tools: /lock|sleep/ },
  // calendar: "Added it to your calendar." / "Moved your dentist appointment to Thursday." with no call.
  { words: /\b(calendar|diary|scheduled|rescheduled|booked|appointments?|meetings?|events?)\b/i, tools: /^calendar$|remind|routine|timer/ },
  { words: /\b(lists?|shopping|groceries|to-?do)\b/i, tools: /^list$/ },
  // jarvis_settings: the GPU model answered "Quiet hours until 7, please." with "Quiet hours set until 7:00 am."
  // and no call (2026-11-20).
  {
    words: /\b(quiet hours?|quiet until|announc\w*|wake ?word|personality|deadpan|butler|speech( rate)?|speaking|talk(ing)?|slow(ed|er)?|faster|sped|metric|imperial|units)\b/i,
    tools: /^jarvis_settings$/,
  },
];

const DONE = "set|set up|moved|rescheduled|deleted|pencil(?:l)?ed (?:it |that )?in|blocked (?:out|off)|put (?:it|that|this) (?:in|on|into)|changed|switched(?: to| over)?|slowed|sped up|enabled|disabled|silenced|removed|ticked off|crossed off|started|created|scheduled|added|booked|sent|texted|messaged|replied|e-?mailed|called|dial(?:l)?ed|rang|saved|logged|stored|recorded|turned (?:[\\w'’-]+ ){0,3}(?:on|off|up|down)|switched (?:on|off)|dimmed|opened|launched|locked|muted|unmuted|paused|resumed|skipped|cancel(?:l)?ed|placed|put (?:in|on)";
const DOING = "set|move|reschedule|delete|book|put (?:it|that|this) (?:in|on)|change|switch|slow|speed up|enable|disable|remove|start|create|schedule|add|send|text|message|reply|call|dial|save|log|turn (?:[\\w'’-]+ ){0,3}(?:on|off|up|down)|switch (?:on|off)|open|launch|lock|mute|pause|remind";

const CLAIMS: RegExp[] = [
  // "I've set a timer", "I have just sent it", "I went ahead and called".
  new RegExp(`\\bI(?:'ve|\u2019ve| have)?(?:\\s+(?:just|also|already|now|went ahead and|gone ahead and))*\\s+(?:${DONE})\\b`, "i"),
  // "I'll remind you at 5", "I'll set that now" (a promise with no call behind it).
  new RegExp(`\\bI(?:'ll|’ll| will)\\s+(?:go ahead and\\s+|now\\s+)?(?:${DOING})\\b`, "i"),
  // "I'll tell Mom you're coming" after "Reply: sounds good" (a person, not "I'll tell you …"; case-sensitive on purpose).
  /\bI(?:'ll|’ll| will)\s+(?:[Tt]ell|[Ll]et)\s+(?:him|her|them|[A-Z][a-z]+)\b/,
  // "Timer set for 10 minutes.", "Reminder created", "Message sent".
  /\b(timer|alarm|countdown|reminder|routine|message|text|sms|email|note|call|entry|appointment|meeting|event)\s+(?:is\s+|has been\s+)?(?:now\s+)?(set|started|created|scheduled|rescheduled|moved|deleted|booked|added|sent|saved|logged|placed)\b/i,
  // "Your timer is now set", "The message has been sent".
  /\b(timer|alarm|countdown|reminder|routine|message|text|sms|email|note|call|lights?|volume|appointment|meeting|event)\b[^.!?\n]{0,30}?\b(?:is|has been|was|have been|are)\s+(?:now\s+|all\s+|successfully\s+)?(set|started|created|scheduled|rescheduled|moved|deleted|booked|added|sent|saved|logged|placed|turned (?:on|off)|switched (?:on|off)|muted)\b/i,
  // "Dentist added to your calendar.", "Moved it on your calendar to Thursday", "It's now on your calendar."
  /\b(added|moved|rescheduled|put|booked|scheduled|pencil(?:l)?ed|blocked)\b[^.!?\n]{0,40}?\b(?:to|on|in|into|onto|off|from)\s+(?:your|the)\s+(?:calendar|diary|schedule)\b|\b(?:is|are|'s)\s+(?:now\s+)?(?:on|in)\s+(?:your|the)\s+(?:calendar|diary)\b/i,
  // "Quiet hours set until 7.", "Deadpan mode engaged.", "Wake word now off", "Speech rate has been lowered".
  // A bare on/off only with "now": "Quiet hours are on from 22:30" is an answer, not a claim.
  /\b(quiet hours|announcements?|wake ?word|personality|speech rate|speaking rate|units|mode)\s+(?:(?:is|are|has been|have been)\s+)?(?:now\s+)?(set|changed|switched|enabled|disabled|engaged|activated|deactivated|updated|lowered|raised|slowed)\b|\b(quiet hours|announcements?|wake ?word)\s+(?:(?:is|are)\s+)?now\s+(on|off)\b/i,
  // "Milk added to your shopping list.", "Eggs removed from the list."
  /\b(added|removed|ticked off|crossed off)\s+(?:to|from|on|off)\s+(?:your|the)\b[^.!?\n]{0,30}?\blist\b/i,
  // "Moved your dentist appointment to Thursday.", "Rescheduled it for 4." (calendar; opening only).
  /^\W*(?:(?:okay|ok|sure|alright|right|certainly|of course|there you go|there we go)\W+)?(?:moved|rescheduled|booked|pencil(?:l)?ed in|blocked out|replied)\b/i,
  // "Setting a 10-minute timer now.", "Sending it."
  /^\W*(?:(?:okay|ok|sure|alright|right|certainly|of course)\W+)?(?:setting|starting|creating|scheduling|adding|sending|texting|calling|dialing|dialling|saving|logging|turning (?:on|off|up|down)|switching (?:on|off)|opening|launching|locking|muting|pausing)\b/i,
  // A bare "Done." / "All set." opening.
  /^\W*(?:done|all set|all done)\b/i,
];

/**
 * Clauses that are offers, questions, refusals, conditions, or about something done before this turn (or by the
 * user) aren't claims.
 */
const NOT_A_CLAIM =
  /\?\s*$|\b(can'?t|cannot|couldn'?t|unable|not able|don'?t|didn'?t|haven'?t|wasn'?t|won'?t|isn'?t|aren'?t|would you|do you want|want me to|shall i|should i|you set|you've set|you have set|you asked|earlier|before|already|a moment ago|last time|once i|when i|if i|after i)\b/i;

/**
 * A sentence whose action waits on the user's answer: "Once you tell me what to say, I'll schedule the call." A real
 * reply (Haiku, 2026-11-25) asked what a cut-off "call me at 4 and tell me to" should say; it was taken as a claim, and
 * the second look replaced the question with "I haven't done anything new this turn".
 */
const WAIT = String.raw`(?:once|when|after|as soon as|if|until) you(?:\s+(?:tell|tells|say|give|let|send|confirm|decide|choose|pick|answer|reply|know)\b|(?:'ve|\u2019ve| have)\s+(?:told|said|given|sent|confirmed|decided|chosen|picked|answered|replied)\b)`;
/**
 * Only what the user is still to do: "when you said lights off, I turned them off" (simple past) is still a claim.
 * Judged per clause, so a claim elsewhere in the sentence counts ("I've set the alarm for 6, and once you tell me the
 * other time I'll set that too").
 */
const WAITS_ON_USER = new RegExp(String.raw`\b${WAIT}`, "i");
/** A clause that is the condition, leading: the clause after it is what waits ("Once you tell me, I'll schedule it"). */
const LEADS_WITH_WAIT = new RegExp(String.raw`^\W*${WAIT}`, "i");

const sentences = (text: string) =>
  text
    .replace(/[*_`#>]/g, "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** "I've set a timer, anything else?" → the claim and the question are judged apart. */
const clauses = (sentence: string) =>
  sentence
    .split(/\s*(?:[,;:–—]|\s-\s)\s*/)
    .map((c) => c.trim())
    .filter(Boolean);

/** The last three CLAIMS ("Moved…", "Setting…", "Done.") only count at the start of a sentence. */
const OPENING_ONLY = CLAIMS.length - 3;

/**
 * The kind of action the reply claims to have done, when one of the offered tools does it: the name of a
 * matching offered tool, else null. `request` = the user's message (says what a bare "Done." refers to).
 */
export function claimedAction(reply: string, request: string, offered: Iterable<string>): string | null {
  const names = [...offered];
  if (!names.length) return null;
  for (const s of sentences(reply)) {
    const cs = clauses(s);
    const claimed = cs.some(
      (c, i) =>
        !WAITS_ON_USER.test(c) &&
        !(i > 0 && LEADS_WITH_WAIT.test(cs[i - 1]!)) &&
        !NOT_A_CLAIM.test(c) &&
        CLAIMS.some((re, k) => (k < OPENING_ONLY || i === 0) && re.test(c)),
    );
    if (!claimed) continue;
    const kinds = KINDS.filter((k) => k.words.test(s));
    for (const k of kinds.length ? kinds : KINDS.filter((k) => k.words.test(request))) {
      const tool = names.find((n) => k.tools.test(n));
      if (tool) return tool;
    }
  }
  return null;
}

/** Enough of the reply is in to tell whether it opens with a claim. */
export function holdLongEnough(held: string): boolean {
  return held.length >= CLAIM_HOLD_CHARS || (held.match(/[.!?](\s|$)/g)?.length ?? 0) >= 2;
}

// ───────────────────────────── live data stated without fetching it ─────────────────────────────
//
// The GPU model (Qwen3.6-35B-A3B) answered "What's the weather like?" with made-up weather ("14°C, light rain";
// real: 9°C, overcast) and no tool call in 4-5 of 24 runs (1.4.0 and 1.5.0 pre-release checks, 2026-11-20).
// runLocalLoop holds back a reply that states such data while none was fetched this turn and, instead of
// showing it, asks the model to call the tool, then runs the tool itself, and as a last resort says it couldn't
// get the data. The made-up text is never shown or spoken.

/** A kind of live data the model can't know without a tool. */
export interface LiveKind {
  name: string;
  /** The user's message asks for it: the whole reply is held until it's clear it doesn't state it unfetched. */
  asked: RegExp;
  /** …unless it's plainly about something else ("convert 20 degrees to fahrenheit"). */
  notAsked?: RegExp;
  /** The reply states it: one clause, its sentence, and what the user stated themselves (echoes don't count). */
  states(clause: string, sentence: string, userStated: string, asked: boolean): boolean;
  /** Tools whose successful result carries it. */
  sources: RegExp;
  /** This turn's context already has it (the briefing's weather line). */
  inContext?: RegExp;
  /** Sent (as a user turn) when the model stated it without any source tool running. */
  nudge: string;
  /** What runLocalLoop runs itself when the model states it unfetched a second time. */
  fallback(request: string): { name: string; args: Record<string, unknown> };
  /** Shown instead when the data couldn't be fetched (the tool failed, or isn't offered). */
  unavailable: string;
}

const NUM =
  "(?:[-−]?\\d+(?:[.,]\\d+)?|(?:minus\\s+)?(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|a hundred|hundred|a few|a couple of|several)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?)";
const TEMP = new RegExp(`(?:^|[^\\w.])(${NUM})\\s*(?:°|º|˚|degrees?\\b|deg\\b|celsius\\b|fahrenheit\\b)`, "gi");
/** Words that make a temperature a weather one. */
const WEATHERISH =
  /\b(outside|outdoors|out there|weather|forecast|currently|right now|today|tonight|tomorrow|this (?:morning|afternoon|evening|week|weekend)|later|highs?|lows?|feels? like|rain\w*|drizzl\w*|showers?|sun|sunny|sunshine|cloud|clouds|cloudy|overcast|wind|winds|windy|breez\w*|snow\w*|sleet|hail|storm\w*|fog\w*|misty?|humid\w*|muggy|chill\w*|cold\w*|cool\w*|warm\w*|mild|hot|freezing|frost\w*|clear|dry|wet|temperature|temps?|jacket|coat|umbrella|dreary|grey|gray|damp|nippy|crisp|bleak|gloomy|miserable|lovely|nice|beautiful|gorgeous)\b/i;
/** Present/future framing for a condition with no number ("It's raining", "Expect showers later"). */
const NOW_OR_SOON =
  /\b(it'?s|it is|it'?ll|it will|going to|gonna|expect\w*|forecast\w*|currently|right now|at the moment|today|tonight|tomorrow|this (?:morning|afternoon|evening|week|weekend)|later|outside|out there|skies)\b/i;
const CONDITION =
  /\b(rain(?:ing|y|s)?|drizzl(?:e|ing|y)|showers?|sunny|sunshine|clear skies|overcast|cloudy|clouds|snow(?:ing|y|s)?|sleet|hail|thunder(?:storms?)?|storm(?:s|y)?|fog(?:gy)?|misty|windy|breezy|gusty|humid|muggy|freezing|frosty?|chilly|icy)\b/gi;
/**
 * Temperature words count only said of the weather ("it's cold", "a mild evening", "chilly out") with a time or
 * "outside" in the sentence: not "Chicago winters are cold", "Cool, here's today's list", "This song is hot right now".
 */
const FEEL_WORD = "cold|warm|hot|mild|nippy|crisp|balmy|sweltering|scorching|chilly|freezing|frigid|bitter|grey|gray|dreary|damp";
const FEEL = new RegExp(
  `\\b(?:it'?s|it is|it'?ll be|it will be|(?:it'?s|it is) going to be|it feels?|feels?|getting|turning|stays?|staying)\\s+(?:(?:a|quite|pretty|rather|very|bit|little|really|so|bitterly|properly|fairly|still|too|seriously|downright)\\s+)*(${FEEL_WORD})\\b|\\b(${FEEL_WORD}|cool)\\s+(?:out|outside|day|night|morning|afternoon|evening|one|start)\\b`,
  "gi",
);
const FEEL_FRAME = /\b(outside|out there|out today|right now|currently|at the moment|today|tonight|tomorrow|this (?:morning|afternoon|evening|week|weekend))\b/i;
/** Present or forecast framing: a sentence with it is about now even when it also says "typical for November". */
const NOW = /\b(right now|currently|at the moment|today|tonight|tomorrow|this (?:morning|afternoon|evening|week|weekend)|outside|out there|here)\b/i;
/** Forecast phrasing that's weather whatever else the sentence says. */
const FORECASTY = new RegExp(
  `\\b(?:highs?|lows?)\\s+(?:of|around|near|about|reaching)\\s+${NUM}|\\bchance of (?:rain|showers|snow|storms?|thunderstorms?|precipitation|sleet)\\b|\\d+\\s*%\\s*(?:chance|humidity)\\b|\\bhumidity (?:of|at|is|around)\\s+\\d|\\bfeels? like\\s+${NUM}|\\bwinds?\\b[^.!?]{0,30}?\\b\\d+\\s*(?:km\\/?h|kph|mph|m\\/s|knots)\\b|\\buv index (?:of|is|at)\\b|\\bthe forecast (?:says|shows|is|calls for|has)\\b`,
  "i",
);
const FAKE_RESULT = /"(?:temperature\w*|temp|feels_like|apparent_temperature|humidity|relative_humidity\w*|condition|weather_code|precipitation\w*|wind_speed\w*)"\s*:\s*(?:-?\d|")/i;
/** Sentences about the climate rather than now ("July in Chicago averages 29°C"), unless they're framed as now (NOW). */
const CLIMATE =
  /\b(average|averages|on average|typical(?:ly)?|usually|normally|generally|tends? to|climate|historically|record (?:high|low)|in (?:january|february|march|april|may|june|july|august|september|october|november|december|winter|summer|spring|autumn))\b/i;
/** Sentences about something else with degrees or "cold": bodies, kitchens, machines, angles, media. */
const NOT_WEATHER =
  /\b(fever|body temp\w*|oven|bake|baking|roast\w*|preheat|fridge|freezer|kettle|brew\w*|steep\w*|angle|rotat\w*|triangle|turn (?:it|the)|latitude|longitude|thermostat|room temp\w*|cpu|gpu|processor|graphics card|ssd|battery|laptop|pc|computer|browser|engine|water temp\w*|song|track|album|playlist|playing|film|movie|episode|novel|game|space|planet|mars|venus|moon|sun'?s surface|boil\w*|melt\w*|freezes at|freezing point|boiling point|absolute zero)\b/i;
/** Clauses that ask, offer, hedge, refuse or quote rather than state. */
const NOT_STATED =
  /\?\s*$|\b(if|unless|in case|whether|can'?t|cannot|couldn'?t|unable|don'?t know|not sure|no (?:live|real-time|current)|without (?:checking|looking)|check(?:ing)?|look(?:ing)? (?:it )?up|find out|want me to|shall i|should i|would you like|you said|you mentioned|you'?re saying|sounds like)\b/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const echoed = (word: string, userStated: string) => !!userStated && new RegExp(`\\b${escapeRe(word)}`, "i").test(userStated);

function statesWeather(clause: string, sentence: string, userStated: string, asked: boolean): boolean {
  // A made-up tool result printed as JSON ({"temperature": 4, "condition": "Partly cloudy"}, seen 2026-11-20).
  if (FAKE_RESULT.test(sentence)) return true;
  if (NOT_WEATHER.test(sentence) || (CLIMATE.test(sentence) && !NOW.test(sentence))) return false;
  if (FORECASTY.test(clause)) return true;
  // A temperature the user didn't give, in a weather sentence or in reply to a weather question.
  if (asked || WEATHERISH.test(sentence)) for (const m of clause.matchAll(TEMP)) if (!echoed(m[1]!, userStated)) return true;
  if (NOW_OR_SOON.test(sentence)) for (const m of clause.matchAll(CONDITION)) if (!echoed(m[1]!.replace(/(?:ing|y|s)$/i, ""), userStated)) return true;
  if (FEEL_FRAME.test(sentence)) for (const m of clause.matchAll(FEEL)) if (!echoed((m[1] ?? m[2])!, userStated)) return true;
  return false;
}

const MONEY = /(?:[$£€¥]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|usd|euros?|pounds)\b)/i;
const MARKET = /\b(stocks?|shares?|share price|trading|trades|ticker|bitcoin|btc|ethereum|eth|crypto(?:currency)?|nasdaq|dow jones|s&p|market cap|exchange rate)\b/i;
const PRICE_NOW = /\b(is|are|at|currently|right now|today|now|trading|sits|sitting|stands|standing|hovering|up|down)\b/i;
const NOT_PRICE_NOW = /\b(was|were|peaked|all-time|ipo|founded|launched|bought|sold|paid|costs?|plan|subscription|per month|a month|(?:19|20)\d\d)\b/i;

/** "weather in Chicago tomorrow" → "Chicago" (only a plainly capitalised place name). */
export function placeIn(request: string): string | undefined {
  const m = /\b(?:in|for|at|near|around)\s+([A-Z][\w'.-]*(?:[ -](?:[A-Z][\w'.-]*|de|del|la|le|on|upon|am))*(?:,\s*[A-Z][\w.]*(?:\s[A-Z][\w.]*)*)?)/.exec(request);
  const place = m?.[1]?.replace(/[.,]+$/, "");
  return place && !/^(?:The|My|Our|This|That|It|I|Today|Tonight|Tomorrow|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/.test(place) ? place : undefined;
}

export const LIVE_KINDS: LiveKind[] = [
  {
    name: "weather",
    asked:
      /\b(weather|forecast|rain(?:ing|y|s)?|drizzl\w*|snow(?:ing|y|s)?|sleet|hail(?:ing)?|storms?|stormy|thunder\w*|sunny|sunshine|cloudy|overcast|fog(?:gy)?|windy|humid(?:ity)?|temperature|degrees|umbrella|jacket|coat|sunscreen|freezing|frost(?:y)?|icy|chilly|outside|how (?:cold|hot|warm))\b/i,
    notAsked: /\b(convert\w*|conversion|celsius|fahrenheit|fever|oven|bake|cpu|gpu|pc|computer|angle|thermostat|room temp\w*|water|body)\b/i,
    states: statesWeather,
    sources: /^weather$|^web_search$|^fetch_page$/,
    inContext: /^Weather data:/m,
    nudge: "[System note: That weather was made up (no tool was called) and the user never saw it. Call `weather` now, then answer as if it's your first reply. Never guess the weather.]",
    fallback: (request) => {
      const location = placeIn(request);
      return { name: "weather", args: location ? { location } : {} };
    },
    unavailable: "I couldn't get the weather just now.",
  },
  {
    name: "price",
    asked: /\b(stock price|share price|stocks?|bitcoin|btc|ethereum|crypto(?:currency)?|nasdaq|dow jones|s&p(?: 500)?|market cap|exchange rate|trading at)\b/i,
    states: (clause, sentence) => MONEY.test(clause) && MARKET.test(sentence) && PRICE_NOW.test(clause) && !NOT_PRICE_NOW.test(sentence),
    sources: /^web_search$|^fetch_page$|^stock_analysis$/,
    nudge: "[System note: That price was made up (nothing was looked up) and the user never saw it. Look it up now (stock_analysis for a company's shares, else web_search), then answer as if it's your first reply. Never guess prices.]",
    fallback: (request) => ({ name: "web_search", args: { query: request.slice(0, 200) } }),
    unavailable: "I couldn't look that price up just now.",
  },
];

/** What the user stated themselves (their message minus its questions): "It's 30 degrees here, what should I wear?" → "It's 30 degrees here". */
export function userStatements(request: string): string {
  return sentences(request)
    .flatMap(clauses)
    .filter((c) => !/\?\s*$/.test(c) && !/^(?:what|what'?s|how|is|are|will|would|should|do|does|did|can|could|any|when|where|which|who|tell me|give me|check|weather|forecast)\b/i.test(c))
    .join(". ");
}

/** The live data kind (among `kinds`) the reply states as fact, else null. `request` = the user's message. */
export function statedLiveData(reply: string, request: string, kinds: LiveKind[] = LIVE_KINDS): LiveKind | null {
  if (!kinds.length) return null;
  const stated = userStatements(request);
  const asked = new Set(kinds.filter((k) => k.asked.test(request) && !k.notAsked?.test(request)));
  for (const s of sentences(reply)) {
    for (const c of clauses(s)) {
      if (NOT_STATED.test(c)) continue;
      const k = kinds.find((k) => k.states(c, s, stated, asked.has(k)));
      if (k) return k;
    }
  }
  return null;
}

// ───────────── cloud turns (chat.ts) ─────────────

/**
 * The second look a cloud model gets when its reply claimed an action and no tool ran (2026-11-24). Unlike the
 * local nudge it allows "that was before this turn" (answered "OK"), so a true claim about the past isn't redone.
 */
export function cloudClaimNudge(tool: string): string {
  return `[System note: your last reply says you did something (${tool.replace(/_/g, " ")}), but no tool ran in this turn, so nothing happened. If the user asked for it just now, call the tool now, then say in one short sentence what you did. If you can't, say so in one sentence. If your reply was only about something done before this turn, or only asked the user something, reply with just: OK]`;
}

/** No tool ran in this turn. */
export const NOTHING_DONE = "(No tool ran, so nothing was actually done. Ask again if you want it.)";

/**
 * What the reply becomes after the second look: the retry's words when it acted (the claim is now true, so nothing
 * more is said aloud) or corrected itself (said aloud); the first reply when the retry said "OK" (about the past) or
 * failed; and the retry's words with NOTHING_DONE when it claimed again without acting.
 */
export function claimRecheck(first: string, again: string, acted: boolean, stillClaims: boolean): { text: string; spoken?: string } {
  if (acted) return { text: again || first };
  if (!again || /^\W*ok\W*$/i.test(again)) return { text: first };
  if (stillClaims) return { text: `${again}\n\n${NOTHING_DONE}`, spoken: NOTHING_DONE };
  return { text: again, spoken: again };
}
