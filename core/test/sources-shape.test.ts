/**
 * Answers that check sources instead of guessing: a regression test for the prompt rule and the shape of the
 * tool output a citation is built from (no extra model call does this, so the shape is the feature).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSettings } from "../src/settings.ts";
import { buildSystemPrompt, SOURCES_LINE } from "../src/persona.ts";
import { cpuPrompt } from "../src/providers/budget.ts";
import { formatPage, formatResults, jsonForReading, webTools } from "../src/tools/web.ts";
import { isForum, outletOf, PAGE_NOTE, SEARCH_NOTE } from "../src/tools/web/sources.ts";
import { formatHits } from "../src/knowledge/tool.ts";

test("the system prompt asks for sources, says to flag disagreement and thin sourcing, and forbids invented citations", () => {
  const sys = buildSystemPrompt(defaultSettings());
  assert.ok(sys.includes(SOURCES_LINE));
  assert.match(SOURCES_LINE, /name the source/);
  assert.match(SOURCES_LINE, /TEXT: \[BBC\]\(url\)/, "chat answers cite with markdown links");
  assert.match(SOURCES_LINE, /VOICE: the outlet/, "spoken answers name the outlet briefly");
  assert.match(SOURCES_LINE, /disagree or are thin/);
  assert.match(SOURCES_LINE, /Never cite what no tool gave you/);
  // The CPU fallback keeps it too (it has web_search).
  assert.ok(cpuPrompt(sys, []).system.includes(SOURCES_LINE));
  assert.ok(SOURCES_LINE.length < 260, "kept short: the CPU prompt budget is tight");
});

test("web_search results carry title, outlet and URL, mark forums, and end with how to check and cite", () => {
  const out = formatResults("rent cap 2026", [
    { title: "Rent cap explained", url: "https://www.bbc.co.uk/news/articles/x1", snippet: "The cap is 5%." },
    { title: "Is the cap real?", url: "https://www.reddit.com/r/x/comments/1", snippet: "I heard 7%" },
    { title: "Rent rules", url: "https://www.gov.uk/private-renting", snippet: "" },
  ]);
  assert.equal(
    out,
    [
      'Web results for "rent cap 2026":',
      "1. Rent cap explained (BBC)",
      "   https://www.bbc.co.uk/news/articles/x1",
      "   The cap is 5%.",
      "2. Is the cap real? (Reddit, a forum: opinions, not facts)",
      "   https://www.reddit.com/r/x/comments/1",
      "   I heard 7%",
      "3. Rent rules (GOV.UK)",
      "   https://www.gov.uk/private-renting",
      SEARCH_NOTE,
    ].join("\n"),
  );
  assert.match(SEARCH_NOTE, /fetch_page the best one or two results first/);
  assert.match(SEARCH_NOTE, /If results disagree or only one weak source has it, say so/);
});

test("fetch_page leads with title, source and URL, then the cite note", () => {
  const out = formatPage({ title: "Rent cap explained", url: "https://www.reuters.com/world/x", text: "Body text." });
  assert.equal(out, `Title: Rent cap explained\nSource: Reuters\nURL: https://www.reuters.com/world/x\n${PAGE_NOTE}\n\nBody text.`);
  assert.match(formatPage({ title: "", url: "https://example.com/a", text: "t", partial: true }), /^Untitled page\nSource: example\.com\nURL: https:\/\/example\.com\/a \(page over 2 MB/);
});

test("fetch_page shows JSON plain fields before nested ones, so a short read keeps them", () => {
  const release = JSON.stringify({ url: "u", author: { login: "x", id: 1, site_admin: false }, tag_name: "1.148.0", assets: [{ name: "a", uploader: { login: "y" }, size: 3 }], published_at: "2026-11-25T09:44:02Z", draft: false, body: null });
  const out = jsonForReading(release);
  assert.ok(out.indexOf('"published_at"') < out.indexOf('"author"'));
  assert.ok(out.indexOf('"tag_name"') < out.indexOf('"assets"'));
  assert.ok(out.indexOf('"size"') < out.indexOf('"uploader"'), "nested objects are ordered too");
  assert.deepEqual(JSON.parse(out), JSON.parse(release), "same data");
  assert.equal(jsonForReading("not json {"), "not json {");
});

test("outlets: known names, Wikipedia in any language, else the bare domain; forums flagged", () => {
  assert.equal(outletOf("https://en.m.wikipedia.org/wiki/X"), "Wikipedia");
  assert.equal(outletOf("https://feeds.bbci.co.uk/x"), "BBC");
  assert.equal(outletOf("https://edition.cnn.com/x"), "CNN");
  assert.equal(outletOf("https://www.example.com/x"), "example.com");
  assert.equal(outletOf("not a url"), "");
  assert.equal(isForum("https://old.reddit.com/r/x"), true);
  assert.equal(isForum("https://apnews.com/x"), false);
});

test("the web tools and file search mark their output as outside text (later risky tools ask first)", () => {
  const byName = new Map(webTools.map((t) => [t.name, t]));
  for (const n of ["web_search", "fetch_page", "news"]) {
    assert.ok(byName.get(n)?.untrusted, `${n} is untrusted`);
    assert.equal(byName.get(n)?.risk, "safe");
  }
  // Files: cited by name and page/section with an open link (see knowledge.test.ts for the full tool).
  const t = formatHits(
    "deposit",
    [{ chunkId: 1, fileId: 1, path: "C:\\Users\\sam\\Documents\\Lease.pdf", loc: "page 3", text: "The deposit is returned within 30 days.", mtime: new Date(2026, 2, 1, 12).getTime(), score: 1, via: ["keyword"] }],
    { files: 10, keywordOnly: false, voice: false },
  );
  assert.match(t, /^From your own files, 1 match for "deposit":\n\[1\] Lease\.pdf \(page 3\)\n    C:\\Users\\sam\\Documents\\Lease\.pdf, changed 1 Mar 2026\n    Open: \[Lease\.pdf\]\(jarvis-file:C%3A%5CUsers/);
  assert.match(t, /e\.g\. \(Lease\.pdf, page 3\)/);
  assert.match(formatHits("x", [], { files: 3, keywordOnly: false, voice: false }), /Say so; don't guess/);
});
