// Answer Bar industry feeds.
// Reads settings.json and every file in industries/ (one file per industry), pulls each source's RSS or Atom feed, keeps items about AI and work,
// merges them with what was published last time, and writes docs/<industry>.json for the
// industry pages on answerbar.io to read. Runs on a schedule in GitHub Actions.
//
// Usage: node build.mjs
// Test:  FIXTURE_DIR=./fixtures node build.mjs   (reads <fixture>/<slug>.xml instead of the web)

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const OUT_DIR = path.join(ROOT, "docs");
const FIXTURE_DIR = process.env.FIXTURE_DIR ? path.resolve(process.env.FIXTURE_DIR) : null;
const NOW = process.env.NOW ? new Date(process.env.NOW) : new Date();
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36 AnswerBarIndustryFeeds/1.0";
const FRED_API_KEY = process.env.FRED_API_KEY || "";

// Whole-word matching, so "ai" does not match "said" or "maintain".
const TERMS = {
  ai: /\b(ai|a\.i\.|artificial intelligence|generative|genai|gen ai|chatgpt|llms?|large language models?|machine learning|chatbots?|copilot|automation)\b/i,
  founders: /\b(founders?|start-?ups?|entrepreneurs?|entrepreneurial|entrepreneurship|solopreneurs?|small business\w*|side hustles?|self-employed|freelanc\w*|new business\w*|business owners?)\b/i,
  work: /\b(workers?|workforce|workplace|jobs|job (loss|losses|market|growth|cuts|seekers?|security)|employ\w*|careers?|consult\w*|coach\w*|advis\w*|freelanc\w*|self-employed|small business\w*|professional services|labou?r market)\b/i
};

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

function decode(s) {
  return String(s ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// Plain text: no tags, straight quotes, and no em or en dashes on the page.
function clean(s) {
  return decode(decode(s))
    .replace(/<[^>]+>/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s*[\u2013\u2014]\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

// Drop photo credits and section labels some outlets put before the text.
function stripCredits(text) {
  return text
    .replace(/^\s*[\w .'&-]{2,40}\/[\w .'&-]{2,40}?\b(Images|Illustrations?|Getty|Unsplash|Stocksy)\b\s*/i, "")
    .replace(/^\s*(The Research|The Big Idea|Topics|Summary)\s+/i, "")
    .replace(/\s*\[(\u2026|\.\.\.)\]\s*$/, "")
    .replace(/\s*The post .* appeared first on .*$/i, "")
    .trim();
}

function shorten(text, max = 220) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = cut.lastIndexOf(". ");
  if (sentence > 80) return cut.slice(0, sentence + 1);
  return cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:]$/, "") + "...";
}

// First paragraph of real text from a feed description, skipping figures, captions and credits.
function lead(html) {
  const body = decode(html ?? "").replace(/<(figure|figcaption|picture|style|script)\b[\s\S]*?<\/\1>/gi, " ");
  for (const m of body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = clean(m[1]);
    if (t.length >= 60 && !/subscribe/i.test(t)) return t;
  }
  return clean(body);
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1].trim() : null;
}

function parseFeed(xml) {
  const items = [];
  for (const block of xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? []) {
    items.push({
      title: clean(tag(block, "title")),
      link: clean(tag(block, "link")),
      date: tag(block, "pubDate") ?? tag(block, "dc:date"),
      summary: lead(tag(block, "description") ?? tag(block, "content:encoded"))
    });
  }
  for (const block of xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? []) {
    const href = block.match(/<link\b[^>]*href="([^"]+)"/i);
    items.push({
      title: clean(tag(block, "title")),
      link: href ? decode(href[1]) : "",
      date: tag(block, "published") ?? tag(block, "updated"),
      summary: lead(tag(block, "summary") ?? tag(block, "content"))
    });
  }
  return items;
}

async function loadFeed(source) {
  if (FIXTURE_DIR) return readFile(path.join(FIXTURE_DIR, `${slug(source.name)}.xml`), "utf8");
  const res = await fetch(source.feed, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5", "Accept-Language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// "feeds.hbr.org" and "hbr.org" are the same site; so are "managers.org.uk" and "www.managers.org.uk".
function siteOf(url) {
  const parts = new URL(url).hostname.split(".");
  const n = /^(co|org|ac|gov)$/.test(parts.at(-2)) && parts.at(-1).length === 2 ? 3 : 2;
  return parts.slice(-n).join(".");
}

function keep(item, source, cutoff) {
  if (!item.title || !/^https:\/\//.test(item.link)) return false;
  const when = new Date(item.date);
  if (Number.isNaN(when.getTime()) || when < cutoff || when > new Date(NOW.getTime() + 864e5)) return false;
  // Links must stay on the outlet that published them (no redirects through third parties).
  if (![].concat(source.linkSite || siteOf(source.feed)).includes(siteOf(item.link))) return false;
  if (/\/newsletters?\//i.test(item.link)) return false;
  const text = `${item.title} ${item.summary.slice(0, 300)}`.replace(/\b[A-Z][\w&]* Consulting Group\b/g, "");
  return source.require.every((t) => TERMS[t].test(text));
}

async function fetchFred(series) {
  if (!FRED_API_KEY) return null;
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${series}&api_key=${FRED_API_KEY}&file_type=json&sort_order=desc&limit=2`;
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`FRED HTTP ${res.status}`);
  const data = await res.json();
  const obs = (data.observations || []).filter((o) => o.value !== ".");
  if (obs.length < 1) return null;
  const latest = parseFloat(obs[0].value);
  const prior = obs.length >= 2 ? parseFloat(obs[1].value) : null;
  return { value: latest, prior, date: obs[0].date };
}

function formatMarketValue(val, fmt) {
  if (fmt === "percent") return val.toFixed(2) + "%";
  if (fmt === "dollars") {
    if (val >= 1000) return "$" + Math.round(val / 100) * 100 / 1000 + "K";
    return "$" + Math.round(val).toLocaleString("en-US");
  }
  return val % 1 === 0 ? String(val) : val.toFixed(1);
}

function formatChange(latest, prior, fmt, changeLabel) {
  if (prior == null) return { change: "", direction: "flat" };
  const diff = latest - prior;
  const sign = diff > 0 ? "+" : "";
  let text;
  if (fmt === "percent") text = sign + diff.toFixed(2) + " " + changeLabel;
  else if (fmt === "dollars") text = sign + "$" + Math.abs(Math.round(diff / 100) * 100).toLocaleString("en-US") + " " + changeLabel;
  else text = sign + (diff % 1 === 0 ? String(diff) : diff.toFixed(1)) + " " + changeLabel;
  const direction = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
  return { change: text, direction };
}

async function buildMarketData(specs) {
  if (!Array.isArray(specs) || !specs.length) return null;
  const results = [];
  for (const spec of specs) {
    if (spec.disabled) continue;
    try {
      if (spec.type === "fred") {
        const obs = await fetchFred(spec.series);
        if (!obs) { results.push({ key: spec.key, value: "--", change: "", direction: "flat" }); continue; }
        const value = formatMarketValue(obs.value, spec.format);
        const { change, direction } = formatChange(obs.value, obs.prior, spec.format, spec.change_label || "");
        results.push({ key: spec.key, value, change, direction });
      }
    } catch (err) {
      console.error(`::warning::market_data ${spec.key}: ${err.message}`);
      results.push({ key: spec.key, value: "--", change: "", direction: "flat" });
    }
  }
  return results.length ? results : null;
}

async function buildIndustry(industry, settings) {
  const outFile = path.join(OUT_DIR, `${industry.key}.json`);
  const previous = existsSync(outFile) ? JSON.parse(await readFile(outFile, "utf8")) : null;
  const cutoff = new Date(NOW.getTime() - settings.keepDays * 864e5);
  const report = [];
  const byColumn = Object.fromEntries(industry.columns.map((c) => [c.key, []]));

  // Start from what was published last time, so a feed that is down does not empty a column.
  for (const col of previous?.columns ?? []) {
    if (!byColumn[col.key]) continue;
    for (const it of col.items) {
      // Re-check carried items against today's rules, so a rule change also cleans out old picks.
      const source = industry.sources.find((s) => s.name === it.source_name && s.column === col.key);
      const asFeedItem = { title: it.headline, link: it.source_url, date: it.published_at, summary: it.summary };
      if (source && keep(asFeedItem, source, cutoff)) byColumn[col.key].push({ ...it, summary: stripCredits(it.summary) });
    }
  }

  for (const source of industry.sources) {
    try {
      const items = parseFeed(await loadFeed(source)).filter((i) => keep(i, source, cutoff));
      for (const i of items) {
        byColumn[source.column].push({
          headline: i.title,
          summary: shorten(stripCredits(i.summary) || i.title),
          source_name: source.name,
          source_url: i.link,
          published_at: new Date(i.date).toISOString()
        });
      }
      report.push({ source: source.name, ok: true, kept: items.length });
    } catch (err) {
      report.push({ source: source.name, ok: false, error: String(err.message ?? err) });
    }
  }

  // Recent first: items from the last freshDays fill the columns. Older items only come back
  // when the whole section would otherwise show fewer than minSectionItems.
  const freshCut = new Date(NOW.getTime() - (settings.freshDays ?? 30) * 864e5);
  const sorted = industry.columns.map((c) => {
    const seen = new Set();
    return byColumn[c.key]
      .filter((i) => (seen.has(i.source_url) ? false : seen.add(i.source_url)))
      .sort((a, b) => new Date(b.published_at) - new Date(a.published_at));
  });
  // The same story from two outlets shows once: skip a headline that shares most of its key words with one already picked.
  const words = (h) => new Set(h.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(" ").filter((w) => w.length > 3 || /^\d/.test(w)));
  const taken = [];
  const sameStory = (i) => {
    const w = words(i.headline);
    return taken.some((t) => { let n = 0; for (const x of w) if (t.has(x)) n++; return n >= 3 && n / Math.min(w.size, t.size) >= 0.5; });
  };
  const take = (i) => { if (sameStory(i)) return false; taken.push(words(i.headline)); return true; };
  const allFresh = sorted.flatMap((list, ci) => list.filter((i) => new Date(i.published_at) >= freshCut).map((i) => ({ i, ci })))
    .sort((a, b) => new Date(b.i.published_at) - new Date(a.i.published_at));
  const picked = industry.columns.map(() => []);
  for (const { i, ci } of allFresh) if (picked[ci].length < settings.maxItemsPerColumn && take(i)) picked[ci].push(i);
  const want = settings.minSectionItems ?? 4;
  const older = sorted
    .flatMap((list, ci) => list.filter((i) => new Date(i.published_at) < freshCut).map((i) => ({ i, ci })))
    .sort((a, b) => new Date(b.i.published_at) - new Date(a.i.published_at));
  for (const { i, ci } of older) {
    if (picked.reduce((n, l) => n + l.length, 0) >= want) break;
    if (picked[ci].length < settings.maxItemsPerColumn && take(i)) picked[ci].push(i);
  }
  const columns = industry.columns.map((c, ci) => ({ key: c.key, label: c.label, items: picked[ci] }));

  const marketData = await buildMarketData(industry.market_data);
  const changed = JSON.stringify(columns) !== JSON.stringify(previous?.columns)
    || JSON.stringify(marketData) !== JSON.stringify(previous?.market_data);
  const out = {
    industry: industry.key,
    title: industry.title,
    updated_at: changed || !previous ? NOW.toISOString() : previous.updated_at,
    columns,
    sources: report
  };
  if (marketData) out.market_data = marketData;
  await writeFile(outFile, JSON.stringify(out, null, 2) + "\n");
  return { industry: industry.key, changed, report, counts: columns.map((c) => `${c.label}: ${c.items.length}`) };
}

const settings = JSON.parse(await readFile(path.join(ROOT, "settings.json"), "utf8"));
const IND_DIR = path.join(ROOT, "industries");
const files = (await readdir(IND_DIR)).filter((f) => f.endsWith(".json")).sort();
await mkdir(OUT_DIR, { recursive: true });
// One file per industry. A problem in one file is reported by name and skipped,
// so it cannot stop or change any other industry.
let failed = 0;
for (const f of files) {
  try {
    const industry = JSON.parse(await readFile(path.join(IND_DIR, f), "utf8"));
    if (f !== `${industry.key}.json`) throw new Error(`file name must match key "${industry.key}"`);
    for (const s of industry.sources) {
      for (const t of s.require) if (!TERMS[t]) throw new Error(`unknown require word "${t}" in ${s.name}`);
    }
    const result = await buildIndustry(industry, settings);
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    failed++;
    console.error(`::warning::FAILED ${f}: ${e.message}`);
  }
}
// A failed industry shows as a warning on the run. It does not stop the others from publishing.
if (failed) console.error(`${failed} industry file(s) failed. See warnings above.`);
