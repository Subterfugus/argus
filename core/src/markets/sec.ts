/**
 * SEC EDGAR: a company's recent filings (8-K, 10-Q, 10-K, insider Form 4s). The CIK comes from EDGAR's own
 * company search (efts.sec.gov), the filings from data.sec.gov. Both are sent a generic User-Agent naming the
 * software only: never the user's name or address (www.sec.gov refuses such requests, these two accept them).
 */

/** What every SEC request carries: the program, no person. */
export const SEC_HEADERS = { "User-Agent": "Argus personal assistant software", Accept: "application/json" };

export const cikSearchUrl = (sym: string) => `https://efts.sec.gov/LATEST/search-index?keysTyped=${encodeURIComponent(sym)}`;
export const submissionsUrl = (cik: string) => `https://data.sec.gov/submissions/CIK${cik.padStart(10, "0")}.json`;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);

/** EDGAR's entity search → the CIK whose ticker list holds exactly this symbol. */
export function parseCik(j: unknown, sym: string): string | undefined {
  const hits = (obj(obj(j)?.hits)?.hits ?? []) as unknown[];
  const want = sym.toUpperCase().replace(/-/g, ".");
  for (const h of hits.map(obj)) {
    const src = obj(h?._source);
    const tickers = String(src?.tickers ?? "")
      .toUpperCase()
      .split(/[,\s]+/)
      .filter(Boolean);
    if (tickers.includes(want) || tickers.includes(sym.toUpperCase())) {
      const id = String(h?._id ?? "");
      if (/^\d{1,10}$/.test(id)) return id;
    }
  }
  return undefined;
}

export interface Filing {
  form: string;
  /** YYYY-MM-DD */
  date: string;
  url: string;
  /** What an 8-K is about, from its item numbers ("earnings", "leadership change"). */
  what?: string;
}

const ITEMS: Record<string, string> = {
  "1.01": "a material agreement",
  "1.02": "an ended agreement",
  "1.05": "a cybersecurity incident",
  "2.01": "an acquisition or sale",
  "2.02": "quarterly results",
  "2.03": "new debt",
  "2.05": "restructuring costs",
  "2.06": "an impairment",
  "3.01": "a listing notice",
  "3.02": "an unregistered share sale",
  "4.01": "an auditor change",
  "4.02": "a restatement",
  "5.02": "a leadership change",
  "5.03": "bylaw changes",
  "5.07": "a shareholder vote",
  "7.01": "an investor announcement",
  "8.01": "other events",
};

const FORMS = new Set(["8-K", "10-Q", "10-K", "20-F", "6-K", "40-F", "S-1", "S-3", "DEF 14A", "SC 13D", "SC 13G"]);

/** Recent filings worth showing (no exhibits-only forms, no 144s), newest first, plus how many Form 4s came in. */
export function parseSubmissions(j: unknown, nowMs: number, days = 120): { filings: Filing[]; form4: number; fiscalYearEnd?: string } {
  const o = obj(j);
  const r = obj(obj(o?.filings)?.recent);
  const cik = String(o?.cik ?? "").replace(/^0+/, "");
  if (!r || !cik) return { filings: [], form4: 0 };
  const col = (k: string) => ((Array.isArray(r[k]) ? r[k] : []) as unknown[]).map((x) => (typeof x === "string" ? x : ""));
  const form = col("form");
  const date = col("filingDate");
  const acc = col("accessionNumber");
  const doc = col("primaryDocument");
  const items = col("items");
  const since = new Date(nowMs - days * 86400_000).toISOString().slice(0, 10);
  const filings: Filing[] = [];
  let form4 = 0;
  for (let i = 0; i < form.length; i++) {
    if (!date[i] || date[i]! < since) break;
    if (form[i] === "4") {
      form4++;
      continue;
    }
    if (!FORMS.has(form[i]!) || filings.length >= 6) continue;
    const what = form[i] === "8-K" ? [...new Set(items[i]!.split(",").map((x) => ITEMS[x.trim()]).filter(Boolean))].slice(0, 2).join(", ") || undefined : undefined;
    const path = doc[i] && !doc[i]!.includes("/") ? doc[i] : "";
    filings.push({
      form: form[i]!,
      date: date[i]!,
      url: `https://www.sec.gov/Archives/edgar/data/${cik}/${acc[i]!.replace(/-/g, "")}/${path}`,
      ...(what ? { what } : {}),
    });
  }
  const fy = typeof o?.fiscalYearEnd === "string" ? o.fiscalYearEnd : undefined;
  return { filings, form4, ...(fy ? { fiscalYearEnd: fy } : {}) };
}
