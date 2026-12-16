import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeDdgUrl, decodeEntities, extractReadable, isDdgAnomaly, parseDdgHtml } from "../src/tools/web/html.ts";
import { fmtAge, parseFeed } from "../src/tools/web/rss.ts";
import { formatForecast, pickPlace, rainWindows, wmoDescription, type Forecast } from "../src/tools/web/weather.ts";

test("decodeEntities", () => {
  assert.equal(decodeEntities("Tom &amp; Jerry &lt;3 &quot;hi&quot; &#39;x&#39; &#x1F600; &nbsp;&mdash;&hellip; &eacute;"), "Tom & Jerry <3 \"hi\" 'x' 😀  —… é");
  assert.equal(decodeEntities("&#150; &#8217;"), "– ’");
  assert.equal(decodeEntities("&unknown; & alone"), "&unknown; & alone");
});

const DDG = `<!DOCTYPE html><html><body><div id="links" class="results">
<div class="result results_links results_links_deep result--ad">
  <div class="links_main links_deep result__body"><h2 class="result__title"><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x&amp;ad_provider=bing">Buy stuff</a></h2>
  <a class="result__snippet" href="#">Sponsored</a></div></div>
<div class="result results_links results_links_deep web-result ">
  <div class="links_main links_deep result__body">
    <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2Fabout%2Freleases%2F&amp;rut=abc">Node.js &mdash; <b>Releases</b></a></h2>
    <div class="result__extras"><div class="result__extras__url"><a class="result__url" href="//duckduckgo.com/l/?uddg=x">nodejs.org/en/about/releases</a></div></div>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">Major <b>Node.js</b> versions enter <b>Current</b> release status for six months &amp; more.</a>
    <div class="clear"></div>
  </div>
</div>
<div class="result results_links results_links_deep web-result ">
  <div class="links_main links_deep result__body">
    <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://en.wikipedia.org/wiki/Node.js">Node.js - Wikipedia</a></h2>
    <a class="result__snippet" href="https://en.wikipedia.org/wiki/Node.js">Node.js is a cross-platform, open-source JavaScript runtime environment.</a>
  </div>
</div>
</div></body></html>`;

test("parseDdgHtml extracts organic results and decodes uddg redirects", () => {
  const r = parseDdgHtml(DDG);
  assert.equal(r.length, 2);
  assert.deepEqual(r[0], {
    title: "Node.js — Releases",
    url: "https://nodejs.org/en/about/releases/",
    snippet: "Major Node.js versions enter Current release status for six months & more.",
  });
  assert.equal(r[1].url, "https://en.wikipedia.org/wiki/Node.js");
  assert.equal(decodeDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.com%2Fb%3Fc%3D1&amp;rut=z"), "https://a.com/b?c=1");
});

test("isDdgAnomaly detects the bot check page", () => {
  assert.equal(isDdgAnomaly(DDG), false);
  assert.equal(isDdgAnomaly(`<div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>`), true);
});

const ARTICLE = `<!doctype html><html><head><title>My Post &amp; Thoughts</title><meta name="description" content="desc">
<style>.x{color:red}</style><script>var a = "<p>not text</p>";</script></head>
<body>
<header><nav><ul><li><a href="/">Home</a></li><li>About</li></ul></nav></header>
<div class="cookie-banner">We use cookies</div>
<main>
<article>
<h1>The Big Title</h1>
<p>First paragraph with <a href="#">a link</a> and <b>bold</b>
text spread over lines.</p>
<p>Second paragraph &mdash; with entities&nbsp;here.
<h2>Section Two</h2>
<ul><li>Item one<li>Item <i>two</i></ul>
<table><tr><th>Name</th><th>Value</th></tr><tr><td>a</td><td>1</td></tr></table>
<pre>code line 1
  code line 2</pre>
<div aria-hidden="true">hidden</div>
<form><input type="text"><button>Subscribe</button></form>
<!-- a comment -->
<p>Final paragraph is long enough that the article is preferred over the whole body, padding padding padding padding padding.</p>
</article>
</main>
<aside>Related links</aside>
<footer>© 2026 Footer</footer>
</body></html>`;

test("extractReadable keeps main content, headings and list items, drops chrome", () => {
  const r = extractReadable(ARTICLE);
  assert.equal(r.title, "My Post & Thoughts");
  assert.equal(r.description, "desc");
  const lines = r.text.split("\n");
  assert.deepEqual(lines.slice(0, 6), [
    "# The Big Title",
    "First paragraph with a link and bold text spread over lines.",
    "Second paragraph — with entities here.",
    "## Section Two",
    "- Item one",
    "- Item two",
  ]);
  assert.ok(lines.includes("Name | Value"));
  assert.ok(lines.includes("a | 1"));
  assert.ok(lines.includes("code line 1"));
  assert.ok(lines.includes("code line 2") || lines.includes("  code line 2".trim()));
  for (const junk of ["Home", "cookies", "not text", "hidden", "Subscribe", "Related", "Footer", "color:red", "comment"]) {
    assert.ok(!r.text.includes(junk), `should drop ${junk}`);
  }
});

test("extractReadable separates adjacent links and drops edit sections", () => {
  const r = extractReadable(
    `<body><div><a href="/a">Everything</a><a href="/b">Announcements</a><a href="/c">Releases</a></div>` +
      `<div class="mw-heading"><h2>History</h2><span class="mw-editsection">[edit]</span></div><p>See <a href="#">Node</a>.js docs.</p></body>`,
  );
  assert.equal(r.text, "Everything Announcements Releases\n## History\nSee Node.js docs.");
});

test("extractReadable falls back to body when there is no article", () => {
  const r = extractReadable("<html><body><nav>menu</nav><div><p>Hello <br>world</p></div></body></html>");
  assert.equal(r.text, "Hello\nworld");
});

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title><![CDATA[BBC News]]></title>
<item><title><![CDATA[Storm hits coast & towns]]></title><link>https://www.bbc.co.uk/news/a1</link><pubDate>Tue, 18 Nov 2026 03:00:00 GMT</pubDate></item>
<item><title>Markets rally &amp; close higher - Reuters</title><link>https://news.google.com/rss/articles/xyz</link><pubDate>Tue, 18 Nov 2026 05:30:00 GMT</pubDate><source url="https://www.reuters.com">Reuters</source></item>
<item><title>No date item</title><guid isPermaLink="true">https://example.com/x</guid></item>
</channel></rss>`;

test("parseFeed handles RSS with CDATA, entities, source and guid links", () => {
  const f = parseFeed(RSS);
  assert.equal(f.title, "BBC News");
  assert.equal(f.items.length, 3);
  assert.deepEqual(f.items[0], { title: "Storm hits coast & towns", link: "https://www.bbc.co.uk/news/a1", source: undefined, published: Date.parse("2026-11-18T03:00:00Z") });
  assert.equal(f.items[1].title, "Markets rally & close higher");
  assert.equal(f.items[1].source, "Reuters");
  assert.equal(f.items[2].link, "https://example.com/x");
  assert.equal(f.items[2].published, undefined);
});

test("parseFeed handles Atom", () => {
  const f = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>Blog</title>
<entry><title type="html">Post &lt;b&gt;one&lt;/b&gt;</title><link rel="alternate" href="https://b.example/1"/><updated>2026-11-17T10:00:00Z</updated></entry></feed>`);
  assert.equal(f.title, "Blog");
  assert.deepEqual(f.items, [{ title: "Post one", link: "https://b.example/1", source: undefined, published: Date.parse("2026-11-17T10:00:00Z") }]);
});

test("fmtAge", () => {
  const now = Date.parse("2026-11-18T06:00:00Z");
  assert.equal(fmtAge(now - 30_000, now), "just now");
  assert.equal(fmtAge(now - 5 * 60_000, now), "5m ago");
  assert.equal(fmtAge(now - 3 * 3600_000, now), "3h ago");
  assert.equal(fmtAge(now - 50 * 3600_000, now), "2d ago");
  assert.equal(fmtAge(undefined, now), "");
});

test("WMO weather code mapping", () => {
  assert.equal(wmoDescription(0), "clear sky");
  assert.equal(wmoDescription(0, false), "clear");
  assert.equal(wmoDescription(3), "overcast");
  assert.equal(wmoDescription(63), "rain");
  assert.equal(wmoDescription(75), "heavy snow");
  assert.equal(wmoDescription(95), "thunderstorms");
  assert.equal(wmoDescription(42), "unknown conditions");
  assert.equal(wmoDescription(null), "unknown conditions");
});

test("pickPlace honours region qualifiers", () => {
  const results = [
    { name: "Paris", latitude: 48.85, longitude: 2.35, country: "France", country_code: "FR", admin1: "Île-de-France", population: 2_000_000 },
    { name: "Paris", latitude: 33.66, longitude: -95.55, country: "United States", country_code: "US", admin1: "Texas", population: 25_000 },
  ];
  assert.equal(pickPlace("Paris", results)!.country, "France");
  assert.equal(pickPlace("Paris, TX", results)!.admin1, "Texas");
  assert.equal(pickPlace("Paris, USA", results)!.admin1, "Texas");
  assert.equal(pickPlace("x", []), null);
});

test("formatForecast and rainWindows", () => {
  const hours = Array.from({ length: 48 }, (_, i) => `2026-11-${i < 24 ? "18" : "19"}T${String(i % 24).padStart(2, "0")}:00`);
  const prob = hours.map((_, i) => (i >= 15 && i <= 18 ? 70 + i - 15 : 10));
  const f: Forecast = {
    current: { time: "2026-11-18T13:15", temperature_2m: 12.4, apparent_temperature: 10.2, relative_humidity_2m: 70, weather_code: 2, wind_speed_10m: 15, wind_gusts_10m: 35, is_day: 1 },
    hourly: { time: hours, precipitation_probability: prob },
    daily: {
      time: ["2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21"],
      weather_code: [61, 3, 0, 71],
      temperature_2m_max: [14, 11, 9, 2],
      temperature_2m_min: [7, 5, 1, -3],
      precipitation_probability_max: [73, 10, 0, 60],
      precipitation_sum: [3.2, 0, 0, 1],
      sunset: ["2026-11-18T16:45"],
    },
  };
  assert.deepEqual(rainWindows(f), ["3pm–6pm (up to 73%)"]);
  const text = formatForecast("Paris, France", f, "metric");
  assert.match(text, /^Paris, France now \(1pm local\): 12°C, partly cloudy, feels like 10°C, humidity 70%, wind 15 km\/h, gusts 35\./);
  assert.match(text, /Today: light rain, high 14°C, low 7°C; rain likely 3pm–6pm \(up to 73%\) \(3\.2 mm total\); sunset 4:45pm\./);
  assert.match(text, /Next days: Thu overcast, 11\/5°C; Fri clear sky, 9\/1°C; Sat light snow, 2\/-3°C, 60% rain\./);
  assert.match(formatForecast("X", f, "imperial"), /°F.*mph/);
});

test("parseBrave strips highlight tags, decodes entities and skips non-web URLs", async () => {
  const { parseBrave } = await import("../src/tools/web.ts");
  const json = {
    web: {
      results: [
        { title: "Calgary <strong>Weather</strong> &amp; Forecast", url: "https://example.com/wx", description: "Today: <strong>4°C</strong>, overcast." },
        { title: "Bad", url: "javascript:alert(1)", description: "x" },
        { title: "Second", url: "http://example.org/b" },
      ],
    },
  };
  assert.deepEqual(parseBrave(json, 5), [
    { title: "Calgary Weather & Forecast", url: "https://example.com/wx", snippet: "Today: 4°C, overcast." },
    { title: "Second", url: "http://example.org/b", snippet: "" },
  ]);
  assert.equal(parseBrave(json, 1).length, 1);
  assert.deepEqual(parseBrave({}, 5), []);
});
