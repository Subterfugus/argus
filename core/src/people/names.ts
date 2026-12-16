/**
 * Who a memory or a question is about: names, nicknames and relations ("Mom" = the person whose relation is
 * mother). Plain rules on the memory text, no model. Used by recall and by people's dates.
 */

/** Relation words → one canonical relation. */
const RELATION_WORDS: Record<string, string> = {
  mom: "mother", mum: "mother", mother: "mother", mommy: "mother", mummy: "mother", mama: "mother",
  dad: "father", father: "father", daddy: "father", papa: "father",
  wife: "wife", husband: "husband", spouse: "spouse", partner: "partner",
  girlfriend: "girlfriend", gf: "girlfriend", boyfriend: "boyfriend", bf: "boyfriend", fiance: "fiance", fiancee: "fiance",
  sister: "sister", sis: "sister", brother: "brother", bro: "brother",
  son: "son", daughter: "daughter",
  grandma: "grandmother", grandmother: "grandmother", nana: "grandmother", granny: "grandmother", gran: "grandmother",
  grandpa: "grandfather", grandfather: "grandfather", granddad: "grandfather", grandad: "grandfather",
  aunt: "aunt", auntie: "aunt", uncle: "uncle", cousin: "cousin", niece: "niece", nephew: "nephew",
  boss: "boss", roommate: "roommate", flatmate: "roommate", stepmom: "stepmother", stepdad: "stepfather",
};

const STOP = new Set(
  "a an the is are was were be to of in on at for and or but with my me i you your it that this as by from has have had do does did not what whats what's who whose when whens when's where how going happening up with about tell anything news latest new lately going on coming soon next birthday birthdays bday anniversary anniversaries dates date day days user users".split(
    " ",
  ),
);

export function relationOf(word: string): string | undefined {
  return RELATION_WORDS[word.toLowerCase().replace(/'s$|’s$/, "")];
}

const words = (s: string): string[] =>
  s
    .replace(/[’]/g, "'")
    .split(/[^A-Za-z0-9'-]+/)
    .map((w) => w.replace(/'s$|'$/i, "").replace(/^'+|'+$/g, ""))
    .filter(Boolean);

/** A canonical key for a person as written ("Mom", "my mother", "The user's mum" → "mother"; "Alex" → "alex"). */
export function personKey(person: string, userName?: string): string {
  let p = person.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ").trim();
  const me = userName?.trim().toLowerCase();
  p = p.replace(/^(the user's|user's|my|our|his|her|their)\s+/, "");
  if (me && p.startsWith(`${me}'s `)) p = p.slice(me.length + 3);
  const rel = relationOf(p);
  if (rel) return rel;
  return p.replace(/'s$/, "").replace(/[^a-z0-9 &-]/g, "").trim();
}

/** The user themself ("our anniversary", "my birthday", "the user's birthday"). */
export function isSelf(person: string, userName?: string): boolean {
  const p = person.toLowerCase().replace(/[’]/g, "'").trim();
  const me = userName?.trim().toLowerCase();
  return /^(i|me|my|our|we|us|the user|user|mine)$/.test(p) || (!!me && (p === me || p === `${me} and i`));
}

/**
 * Names and relations a memory ties together: "Sam's mother is called Linda" / "Linda is the user's mom" /
 * "My sister Emma" → [["mother", "linda"]]. Lower case.
 */
export function relationLinks(text: string): [string, string][] {
  const t = text.replace(/[’]/g, "'");
  const out: [string, string][] = [];
  const REL = "([A-Za-z]+)";
  const NAME = "([A-Z][a-z]+(?:\\s[A-Z][a-z]+)?)";
  const owner = "(?:[Tt]he user's|[Uu]ser's|[Mm]y|[A-Z][a-z]+'s)";
  const pats: [RegExp, number, number][] = [
    [new RegExp(`${owner}\\s+${REL}(?:'s name)?\\s+(?:is called|is named|is|=|,|:)\\s+${NAME}`, "g"), 1, 2],
    [new RegExp(`${NAME}\\s+is\\s+${owner}\\s+${REL}\\b`, "g"), 2, 1],
    [new RegExp(`${owner}\\s+${REL}\\s+${NAME}`, "g"), 1, 2],
  ];
  for (const [re, ri, ni] of pats) {
    for (const m of t.matchAll(re)) {
      const rel = relationOf(m[ri]);
      const name = m[ni]?.trim();
      if (!rel || !name || relationOf(name) || STOP.has(name.toLowerCase())) continue;
      if (!out.some(([r, n]) => r === rel && n === name.toLowerCase())) out.push([rel, name.toLowerCase()]);
    }
  }
  // Nicknames: "Alexander goes by Alex", "Elizabeth's nickname is Liz", "Robert (Bob)".
  for (const m of t.matchAll(new RegExp(`${NAME}(?:\\s+(?:goes by|is called|is known as)|'s nickname is|,? nicknamed|\\s+\\(|\\s+aka)\\s+"?${NAME}`, "g"))) {
    const [a, b] = [m[1].toLowerCase(), m[2].toLowerCase()];
    if (a !== b && !STOP.has(a) && !STOP.has(b) && !relationOf(a)) out.push([a, b]);
  }
  return out;
}

/** Name-like words of a question ("what's going on with Alex?" → ["alex"]; "when's Mom's birthday" → ["mother"]). */
export function personTerms(query: string): string[] {
  const out = new Set<string>();
  for (const w of words(query)) {
    const lw = w.toLowerCase();
    const rel = relationOf(lw);
    if (rel) out.add(rel);
    else if (!STOP.has(lw) && lw.length >= 2 && !/^\d+$/.test(lw)) out.add(lw);
  }
  return [...out];
}

/**
 * Expand the people a question names through the memories: a relation adds the name it's linked to, a name adds
 * its relation. Returns lower-case terms (names and canonical relations).
 */
export function expandPeople(terms: string[], memories: { text: string }[]): Set<string> {
  const all = new Set(terms);
  const links = memories.flatMap((m) => relationLinks(m.text));
  for (const [rel, name] of links) {
    const first = name.split(" ")[0];
    if (all.has(rel) || all.has(name) || all.has(first)) {
      all.add(rel);
      all.add(name);
      all.add(first);
    }
  }
  return all;
}

/** Does this text mention any of the (lower-case) people terms, as a whole word or a relation synonym? */
export function mentions(text: string, terms: Set<string>): boolean {
  const ws = words(text).map((w) => w.toLowerCase());
  for (const w of ws) {
    if (terms.has(w)) return true;
    const rel = relationOf(w);
    if (rel && terms.has(rel)) return true;
  }
  // Two-word names ("Alex Chen").
  const low = ` ${ws.join(" ")} `;
  for (const t of terms) if (t.includes(" ") && low.includes(` ${t} `)) return true;
  return false;
}
