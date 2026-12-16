/**
 * Categories: the user's corrections first (learned per merchant key, store.ts), then these keyword rules.
 * Category names are plain words the user would say; "food" covers Groceries and Dining.
 */
import type { MoneyTxKind } from "@jarvis/protocol";

export const CATEGORIES = [
  "Groceries",
  "Dining",
  "Transport",
  "Fuel",
  "Shopping",
  "Rent & housing",
  "Utilities",
  "Subscriptions",
  "Entertainment",
  "Health",
  "Travel",
  "Insurance",
  "Education",
  "Gifts & donations",
  "Fees",
  "Income",
  "Transfers",
  "Other",
] as const;

const RULES: [RegExp, string][] = [
  [/\b(grocer|grocery|supermarket|market|mart|foods?\b|produce|butcher|bakery|aldi|lidl|trader|whole ?foods|safeway|kroger|tesco|sainsbury|costco)/i, "Groceries"],
  [/\b(restaurant|cafe|café|coffee|espresso|pizza|burger|grill|diner|bistro|kitchen|taco|sushi|bar\b|pub\b|brew|bagel|deli|noodle|thai|ramen|bbq|eatery|lunch|dinner|breakfast|brunch|takeaway|takeout|doordash|ubereats|uber eats|grubhub|deliveroo|just ?eat|starbucks|mcdonald|chipotle|subway)/i, "Dining"],
  [/\b(fuel|gas station|petrol|shell\b|chevron|exxon|bp\b|texaco|esso|mobil|ev charg|supercharg)/i, "Fuel"],
  [/\b(uber|lyft|taxi|cab\b|transit|metro|subway fare|rail|train|bus\b|parking|toll|bike share|scooter|mta|tfl|clipper)/i, "Transport"],
  [/\b(rent|landlord|mortgage|property mgmt|property management|hoa\b|apartments?)/i, "Rent & housing"],
  [/\b(electric|power|energy|water|sewer|utility|utilities|internet|broadband|wireless|mobile plan|phone bill|telecom|gas co|comcast|xfinity|verizon|at&t|t-mobile|vodafone)/i, "Utilities"],
  [/\b(netflix|spotify|hulu|disney|hbo|max\b|youtube premium|apple\.com\/bill|icloud|google one|prime video|audible|patreon|substack|adobe|microsoft 365|dropbox|subscription|membership|monthly plan|streaming|gym|fitness)/i, "Subscriptions"],
  [/\b(cinema|movie|theater|theatre|concert|ticket|steam|playstation|xbox|nintendo|game|museum|bowling|arcade)/i, "Entertainment"],
  [/\b(pharmacy|chemist|drug ?store|cvs|walgreens|boots|doctor|dental|dentist|clinic|hospital|medical|optician|vision|health|therapy)/i, "Health"],
  [/\b(airline|airways|air\b|flight|hotel|motel|inn\b|airbnb|booking\.com|expedia|hostel|resort|car rental|hertz|avis)/i, "Travel"],
  [/\b(insurance|insurer|assurance|geico|allstate|progressive)/i, "Insurance"],
  [/\b(tuition|school|college|university|course|udemy|coursera|books?\b|textbook)/i, "Education"],
  [/\b(donation|charity|foundation|gofundme|gift)/i, "Gifts & donations"],
  [/\b(amazon|ebay|etsy|walmart|target|ikea|best buy|electronics|clothing|apparel|shoes|store|shop|outlet|hardware|home depot|lowe)/i, "Shopping"],
];

/** A category from a merchant name or description (and the kind), "Other" when nothing fits. */
export function guessCategory(text: string, kind: MoneyTxKind): string {
  if (kind === "income") return "Income";
  if (kind === "payment" || kind === "transfer") return "Transfers";
  if (kind === "fee") return "Fees";
  for (const [re, c] of RULES) if (re.test(text)) return c;
  return "Other";
}

/** The user's word for a category → the categories it covers ("food" → Groceries + Dining). */
export function categoriesFor(word: string): string[] {
  // Spaced the way cleanCategory stores it: "eating  out" is "eating out" (it was stored as "Eating out", which no
  // spending question for "eating out" or "food" counted).
  const w = word.toLowerCase().replace(/\s+/g, " ").trim();
  if (!w) return [];
  if (/^(food|eating|meals?)$/.test(w)) return ["Groceries", "Dining"];
  if (/^(eating out|restaurants?|takeaways?|takeout|coffee)$/.test(w)) return ["Dining"];
  if (/^(car|driving|gas|petrol)$/.test(w)) return ["Fuel", "Transport"];
  if (/^(bills?)$/.test(w)) return ["Rent & housing", "Utilities", "Insurance", "Subscriptions"];
  if (/^(rent|housing|home)$/.test(w)) return ["Rent & housing"];
  if (/^(subs?|subscriptions?|streaming)$/.test(w)) return ["Subscriptions"];
  const exact = CATEGORIES.find((c) => c.toLowerCase() === w || c.toLowerCase().startsWith(w));
  if (exact) return [exact];
  const loose = CATEGORIES.filter((c) => c.toLowerCase().includes(w));
  return loose.length ? [...loose] : [cleanCategory(word)];
}

/**
 * A category given for one transaction, stored under the names the queries use: "food" for a lunch is Dining
 * (stored as "Food" it was invisible to "how much did I spend on food", which means Groceries + Dining). A word
 * that covers several is settled by what was bought (`hint`), else its first; a category of the user's own
 * ("Pets") is kept, tidied.
 */
export function canonicalCategory(word: string, hint: string, kind: MoneyTxKind): string {
  const c = cleanCategory(word);
  const known = CATEGORIES as readonly string[];
  if (known.includes(c)) return c;
  const covers = categoriesFor(word).filter((x) => known.includes(x));
  if (!covers.length) return c;
  if (covers.length === 1) return covers[0]!;
  const g = guessCategory(hint, kind);
  return covers.includes(g) ? g : covers[0]!;
}

/** A category the user typed, tidied ("eating out" → "Eating out"); known names keep their spelling. */
export function cleanCategory(s: string): string {
  const t = s.replace(/\s+/g, " ").trim().slice(0, 40);
  const known = CATEGORIES.find((c) => c.toLowerCase() === t.toLowerCase());
  return known ?? (t ? t.charAt(0).toUpperCase() + t.slice(1) : "Other");
}
