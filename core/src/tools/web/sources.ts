/**
 * Citing the web: the outlet a URL belongs to ("BBC", "Reuters", else its domain), and the short notes the web
 * tools end with so a factual answer names its sources instead of guessing. The matching rule is in the system
 * prompt (persona.ts SOURCES_LINE). No extra model call: it's all in the prompt and the tool output's shape.
 */

const OUTLETS: Record<string, string> = {
  "bbc.co.uk": "BBC",
  "bbc.com": "BBC",
  "bbci.co.uk": "BBC",
  "reuters.com": "Reuters",
  "apnews.com": "AP",
  "nytimes.com": "The New York Times",
  "theguardian.com": "The Guardian",
  "washingtonpost.com": "The Washington Post",
  "wsj.com": "The Wall Street Journal",
  "ft.com": "the Financial Times",
  "bloomberg.com": "Bloomberg",
  "economist.com": "The Economist",
  "cnn.com": "CNN",
  "npr.org": "NPR",
  "aljazeera.com": "Al Jazeera",
  "theverge.com": "The Verge",
  "arstechnica.com": "Ars Technica",
  "wired.com": "Wired",
  "techcrunch.com": "TechCrunch",
  "nature.com": "Nature",
  "science.org": "Science",
  "who.int": "the WHO",
  "cdc.gov": "the CDC",
  "nhs.uk": "the NHS",
  "gov.uk": "GOV.UK",
  "github.com": "GitHub",
  "stackoverflow.com": "Stack Overflow",
  "reddit.com": "Reddit",
  "youtube.com": "YouTube",
  "medium.com": "Medium",
  "imdb.com": "IMDb",
};

/** "https://www.bbc.co.uk/news/x" → "BBC"; "https://en.wikipedia.org/…" → "Wikipedia"; else the bare domain. */
export function outletOf(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\.|^m\./, "");
  } catch {
    return "";
  }
  if (/(^|\.)wikipedia\.org$/.test(host)) return "Wikipedia";
  for (const [d, name] of Object.entries(OUTLETS)) if (host === d || host.endsWith(`.${d}`)) return name;
  return host;
}

/** User-generated or forum sites: fine for opinions and how-tos, weak for facts. */
export function isForum(url: string): boolean {
  return /(^|\.)(reddit\.com|quora\.com|stackexchange\.com|medium\.com|substack\.com|x\.com|twitter\.com|facebook\.com|tiktok\.com|youtube\.com)$/i.test(
    (() => {
      try {
        return new URL(url).hostname.replace(/^www\./, "");
      } catch {
        return "";
      }
    })(),
  );
}

/** web_search's closing note: snippets aren't the page, and what to cite. */
export const SEARCH_NOTE =
  "Snippets are not the full page: for a fact that matters, fetch_page the best one or two results first. Cite what you use (chat: [title](url); voice: the outlet's name). If results disagree or only one weak source has it, say so.";

/** fetch_page's closing note. */
export const PAGE_NOTE = "Cite this page if you use it (chat: [title](url); voice: the outlet's name).";
