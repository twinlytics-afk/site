// Generate an SEO post.
// Topic priority: CLI arg -> content/topics.txt -> Search Console opportunities
// -> Claude proposes. Publishes as styled HTML with a diagram and internal links.
import fs from "node:fs";
import { renderDiagram, DIAGRAM_SCHEMA } from "./diagram.mjs";
import { fetchQueries, opportunities, isJunkQuery } from "./gsc.mjs";
import { CATS, PILLARS, readPosts, sync } from "./sync-blog.mjs";

const KEY = process.env.ANTHROPIC_API_KEY;
if (!KEY) { console.error("Set ANTHROPIC_API_KEY"); process.exit(1); }
const QUEUE = "content/topics.txt";
const SITE = "https://twinslytics.com";
const TEMPLATE = "blog-ga4-roas-lying.html";
const NICHE = "data and automation engineering for ecommerce/DTC and operations teams — attribution and true ROAS, data pipelines and reliability, AI agents and workflow automation, marketplace/ERP integration, SEO systems, and marketing analytics";

async function claude(system, user, max = 3000) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: max, system, messages: [{ role: "user", content: user }] }),
  });
  const data = await res.json();
  return { text: (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n").trim(), raw: data };
}

async function claudeJson(system, user, max = 900) {
  const { text } = await claude(system, user, max);
  const body = text.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch { return null; }
}

const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = s => esc(s).replace(/"/g, "&quot;");
const stripTags = s => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

async function popularity() {
  try { const r = await fetch(SITE + "/api/views"); return r.ok ? await r.json() : {}; }
  catch { return {}; }
}

// AI & automation is too thin to be its own link cluster.
const clusterOf = cat => (cat === "AI & automation" ? "Data engineering" : cat);

// Diversity. Left alone, the picker leaned toward the most-viewed posts and
// the blog turned into ten "Build an AI agent that..." posts in a row, which
// competed with each other for the same queries. So: rotate categories, and
// reject a topic or title that opens like, or mostly overlaps, a recent one.
const RECENT_N = 10;
const recent = readPosts().slice(0, RECENT_N);
const STOP = new Set("a an the to for of and or in on with your you how why what when that this by from is are vs".split(" "));
const words = s => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
const opener = s => words(s).slice(0, 3).join(" ");
const keyset = s => new Set(words(s).filter(w => !STOP.has(w)));
function tooSimilar(text) {
  const o = opener(text), k = keyset(text);
  return recent.find(p => {
    if (opener(p.title) === o) return true;
    const pk = keyset(p.title);
    const inter = [...k].filter(w => pk.has(w)).length;
    return inter / (new Set([...k, ...pk]).size || 1) >= 0.5;
  });
}
// The category least used among the last six posts (ties: least used overall).
function targetCategory() {
  const all = readPosts();
  const last = all.slice(0, 6);
  const n = (list, c) => list.filter(p => p.category === c).length;
  return [...CATS].sort((a, b) => n(last, a) - n(last, b) || n(all, a) - n(all, b))[0];
}
const TARGET = targetCategory();
const recentList = recent.map(p => `- ${p.title} [${p.category}]`).join("\n");
const diversityRules = `Recently published (newest first):\n${recentList}\n
Rules: do NOT reuse the opening words or sentence pattern of any recent title (e.g. if several start "Build an AI agent that...", do not write another). Pick a different angle and format: a how-to, a diagnosis, a comparison, a checklist, a decision guide, a teardown of a common mistake.`;
// Commercial intent. Three months of GSC (Sep–Dec 2026): ~4k impressions, 20 clicks,
// near-zero leads. Informational and news topics ("what is a gtm container") bring
// impressions from people who will never hire us. Every post now targets a reader
// who has the problem and a budget, and ends at the matching service.
const INTENT_RULES = `Commercial intent is mandatory. Pick topics a buyer searches when they already have the problem and are deciding how to fix it: "how do I fix / reconcile / automate / set up X", "X tool vs building it", "cost / effort / timeline of X", "why our numbers don't match", "agency vs in-house for X". The reader should be a marketing lead, founder, head of ecommerce or finance at a company that could hire a data team.
Reject: pure definitions ("what is X"), news, industry trends, career or learning topics, and anything a hobbyist or student would search.
Every topic must map to one of these services: true ROAS & marketing analytics, attribution fixes, data pipelines & warehouse, AI agents & workflow automation, marketplace/ERP integration.`;
const cleanLine = text => text.split("\n")[0].replace(/^[-*\d.\s]+/, "").replace(/^["']|["']$/g, "").trim();

// Asks for a topic, and re-asks (up to 3 times) when it collides with a recent post.
async function askTopic(sys, usr) {
  let feedback = "", topic = "";
  for (let i = 0; i < 3; i++) {
    const { text, raw } = await claude(sys, usr + feedback, 500);
    topic = cleanLine(text);
    if (!topic) { console.error("Topic call returned nothing:", JSON.stringify(raw).slice(0, 400)); return ""; }
    const clash = tooSimilar(topic);
    if (!clash) return topic;
    console.log(`Topic too close to "${clash.title}", retrying:`, topic);
    feedback += `\n\nRejected (too close to "${clash.title}"): ${topic}. Propose something clearly different.`;
  }
  return topic;
}

function relatedTo(category, arts, n = 2) {
  const want = clusterOf(category);
  const inCluster = arts.filter(a => clusterOf(a.category) === want);
  const rest = arts.filter(a => clusterOf(a.category) !== want);
  return [...inCluster, ...rest].slice(0, n);
}

// Fetched once per run: topic picking and keyword targeting both read it.
let gscCache;
async function gscRows() {
  if (gscCache !== undefined) return gscCache;
  try { gscCache = await fetchQueries({ siteUrl: SITE + "/", days: 90, withPages: true }); }
  catch (e) { console.error("GSC lookup failed, continuing without it:", e.message); gscCache = null; }
  return gscCache;
}

async function searchDemand() {
  try {
    const rows = await gscRows();
    if (!rows) { console.log("GSC: no GSC_SA_KEY, skipping search-demand topics"); return []; }
    const opp = opportunities(rows);
    console.log(`GSC: ${rows.length} queries, ${opp.length} opportunities`);
    return opp;
  } catch (e) {
    console.error("GSC lookup failed, continuing without it:", e.message);
    return [];
  }
}

async function pickTopic() {
  if (fs.existsSync(QUEUE)) {
    const lines = fs.readFileSync(QUEUE, "utf-8").split("\n").map(l => l.trim()).filter(Boolean);
    if (lines.length) return { topic: lines[0], fromQueue: true };
  }

  const arts = readPosts();
  const covered = arts.map(a => `- ${a.title}`).join("\n") || "(none yet)";
  const opp = await searchDemand();

  if (opp.length) {
    // Which of our pages Google shows for each query, with its title — so the model can
    // tell a direct match (don't duplicate it) from a tangential one (the real gap).
    const titleOf = Object.fromEntries(arts.map(a => ["/" + a.file.replace(/\.html$/, ""), a.title]));
    const demand = opp.map(r => {
      const pg = r.pages?.[0];
      const shown = pg ? `shown via ${pg.page}${titleOf[pg.page] ? ` ("${titleOf[pg.page]}")` : ""} at position ${pg.position.toFixed(1)}` : "no page of ours shown";
      return `- "${r.query}" — ${r.impressions} impressions, ${r.clicks} clicks, avg position ${r.position.toFixed(1)}; ${shown}`;
    }).join("\n");
    const sys = `You plan SEO blog topics for Twinslytics, ${NICHE}.
These are real Google Search Console queries the site already appears for but does not rank well on — existing demand that is winnable with a dedicated article.
Pick the single highest-value cluster of related queries and return ONE topic line that targets it head-on: lowercase, no quotes, no numbering, under 12 words. It must not duplicate an already-published article.
Prefer queries with high impressions and weak position, but judge relevance before volume. IGNORE any query that is a company or product name rather than a question — this site ranks incidentally for other vendors whose names also end in "lytics", and an article about a competitor's brand is worthless. Also ignore anything that looks like a scraper's query or an internal hostname.
Each query lists the page of ours Google currently shows for it. If that page is already a direct, on-topic answer, writing another article would compete with it — skip that query. The opportunity is where the page shown is only tangentially related (a different angle than the query asks for): there, a dedicated article that answers the query head-on is what is missing.
Long conversational queries are valuable: they come from AI search and state the reader's problem in their own words. Prefer them over short generic head terms when the intent is clearer.
${INTENT_RULES}
Among commercial clusters, judge value by impressions and weak position; a smaller cluster with buying intent beats a bigger informational one.
When two clusters are close in value, prefer one that fits the "${TARGET}" category — the blog has had little of it lately.
${diversityRules}`;
    const usr = `Search Console queries with weak rankings:\n${demand}\n\nAlready published:\n${covered}\n\nReturn the single best next topic.`;
    // Higher than it looks like it needs: a multi-instruction system prompt makes the
    // model think longer before answering, and a tight cap here previously spent the
    // whole budget on that reasoning and left nothing for the actual topic line.
    const topic = await askTopic(sys, usr);
    if (topic) { console.log("Topic from search demand:", topic); return { topic, fromQueue: false }; }
    console.error("Search-demand topic call returned nothing, falling back");
  }

  // Nothing from GSC (new site, API off, or no weak-position queries yet).
  const views = await popularity();
  const ranked = arts.map(a => ({ ...a, v: views["/" + a.file] || 0 })).sort((x, y) => y.v - x.v);
  const list = ranked.map(a => `- ${a.title} (${a.v} views)`).join("\n") || "(none yet)";
  const sys = `You plan SEO blog topics for Twinslytics, ${NICHE}. Return ONLY one topic line: lowercase, no quotes, no numbering, under 12 words. It must be a genuinely NEW angle not already covered.
The next post MUST belong to the "${TARGET}" category.
${INTENT_RULES} Use view counts only as a hint about what readers care about, never as a template to copy.
${diversityRules}`;
  const usr = `Published posts with view counts (higher = more popular):\n${list}\n\nPropose the single best next topic to write.`;
  const topic = await askTopic(sys, usr);
  console.log("Claude proposed topic:", topic);
  return { topic, fromQueue: false };
}

const cli = process.argv.slice(2).join(" ").trim();
let topic, fromQueue = false;
if (cli) { topic = cli; }
else { const p = await pickTopic(); topic = p.topic; fromQueue = p.fromQueue; }
if (!topic) { console.log("No topic could be determined — nothing to do."); process.exit(0); }
console.log("Topic:", topic, fromQueue ? "(from queue)" : "(auto)");

// Keyword targeting. The topic line alone used to be all the writer saw, so the
// exact wording people search with only reached the title/H1/body by accident.
// Pick real queries from Search Console for this topic; anything the model
// returns that is not verbatim in the list is dropped, so nothing is invented.
async function pickKeywords(topic) {
  const rows = (await gscRows() || []).filter(r => !isJunkQuery(r.query));
  if (!rows.length) return null;
  const list = rows.slice(0, 300).map(r => {
    const pg = r.pages?.[0];
    return `- ${r.query} | ${r.impressions} impr | pos ${r.position.toFixed(1)}${pg ? ` | shown via ${pg.page} at ${pg.position.toFixed(1)}` : ""}`;
  }).join("\n");
  const out = await claudeJson(
    `You do keyword targeting for one SEO article by Twinslytics, ${NICHE}.
From the Search Console queries given, choose the ones this article should target. Return ONLY minified JSON: {"primary":"...","secondary":["..."],"questions":["..."]}
primary: the one query the article should rank for — best mix of impressions, buying intent and fit to the topic. Copy it verbatim from the list. Do not pick a query whose page shown is already a direct, on-topic answer ranking above position 10: that page owns it.
secondary: 2-6 more queries from the list with the same intent (variants, synonyms, sub-questions), verbatim.
questions: up to 4 queries from the list phrased as questions, verbatim, that the article's FAQ should answer.
Ignore other companies' brand names and queries unrelated to the topic. If nothing fits, return {"primary":"","secondary":[],"questions":[]}.`,
    `Topic: ${topic}\n\nQueries (query | impressions | average position | page shown):\n${list}`, 1200);
  const known = new Map(rows.map(r => [r.query.toLowerCase(), r]));
  const find = q => known.get(String(q || "").toLowerCase().trim());
  const primary = find(out?.primary);
  if (!primary) return null;
  const pickAll = arr => [...new Map((Array.isArray(arr) ? arr : []).map(find).filter(r => r && r.query !== primary.query).map(r => [r.query, r])).values()];
  return { primary, secondary: pickAll(out.secondary).slice(0, 6), questions: pickAll(out.questions).slice(0, 4) };
}
const kw = await pickKeywords(topic);
if (kw) console.log("Keywords:", JSON.stringify({ primary: kw.primary.query, secondary: kw.secondary.map(r => r.query), questions: kw.questions.map(r => r.query) }));
else console.log("Keywords: none matched in Search Console, writing from the topic alone");

// Cut on a word boundary: slice(0, 60) used to leave slugs like "...before-roas-dr".
function slugify(s, max = 60) {
  let out = "";
  for (const w of s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ")) {
    const next = out ? `${out}-${w}` : w;
    if (next.length > max) break;
    out = next;
  }
  return out || s.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, max);
}
// The URL carries the primary query's words (minus question filler) when there is one.
const slugSource = kw ? kw.primary.query.replace(/^(how (do|can|should|to) (i|we|you)?|what (is|are)|why (do|does|is|are)|is there)\s+/i, "") : topic;
const slug = slugify(slugSource);
const file = `blog-${slug}.html`;
// Cloudflare serves every .html file at its extensionless twin via a redirect
// and there's no config that turns that off without also breaking "/" ->
// index.html. So `file` is the real filename on disk, and `url` is the only
// address the site should ever advertise about itself — canonical, og:url,
// JSON-LD, sitemap, and every internal link.
const url = `${SITE}/blog-${slug}`;
const stripHtml = f => f.replace(/\.html$/, "");
function consume() {
  if (!fromQueue) return;
  const rest = fs.readFileSync(QUEUE, "utf-8").split("\n").map(l => l.trim()).filter(Boolean).slice(1);
  fs.writeFileSync(QUEUE, rest.join("\n") + (rest.length ? "\n" : ""));
}
if (fs.existsSync(file)) { console.log("Exists, skipping:", file); consume(); process.exit(0); }

const system = `You write SEO blog posts for Twinslytics, ${NICHE}.
Voice: direct, concrete, no fluff, plain verbs, sentence case. Real specifics over buzzwords.
Output ONLY the inner article body as HTML fragments using ONLY these tags: <p>, <h2>, <ul>, <li>, <strong>, <em>. No <html>, <head>, no <h1>, no code fences, no commentary.
Write for a buyer, not a student: the reader has this problem at work and is deciding whether to fix it in-house or bring in help. Open with the symptom they see, in their words. Include one section on what fixing it actually takes (data sources, team, rough effort and timeline, what moves the cost), and end with a short section on signs it is time to get outside help. No hard sell, no prices, no "contact us" lines; the page adds its own call to action.
Structure: a strong opening hook, then 4-6 <h2> sections with substance, then a takeaway, then a final <h2>FAQ</h2> section. 900-1300 words before the FAQ. Section headings under 44 characters. Never invent client names or fake statistics.
FAQ format, exactly: for each question <p><strong>Question?</strong></p> followed by one <p> answering it in 2-4 plain sentences.`;
const kwBlock = kw ? `

Target search queries (real wording from Google Search Console):
Primary: "${kw.primary.query}"
${kw.secondary.length ? `Secondary: ${kw.secondary.map(r => `"${r.query}"`).join(", ")}\n` : ""}Rules: use the primary query's wording, or a close natural variant, in the first paragraph and in one <h2>. Work each secondary query's wording naturally into a heading or sentence where it fits. Never stuff keywords or repeat a phrase unnaturally; readability wins.
FAQ: ${kw.questions.length ? `answer these questions, keeping their wording (fix only grammar and capitalisation): ${kw.questions.map(r => `"${r.query}"`).join("; ")}; add more only if fewer than 3.` : "3-4 questions a buyer with this problem would ask."}` : `

FAQ: 3-4 questions a buyer with this problem would ask.`;
const { text: inner, raw } = await claude(system, `Write the article. Topic: ${topic}${kwBlock}`, 5000);
if (!inner) { console.error("No content:", JSON.stringify(raw).slice(0, 400)); process.exit(1); }

// Search-result copy is written deliberately: it is the whole CTR lever.
const metaSys = `You write search-result copy for Twinslytics, ${NICHE}.
Return ONLY minified JSON: {"title":"...","description":"...","category":"..."}
title: the SEO title/headline. Under 60 characters, sentence case, no site name, no quotes. Capitalise acronyms correctly (ROAS, GA4, CAPI, LTV, CRM, dbt, MMM, CAC, DTC). Concrete and specific — it competes for a click against nine other results.
description: 140-158 characters, one or two sentences, says what the reader gets and why it matters. No ellipsis, no truncation mid-sentence, no "in this article".
category: EXACTLY one of: ${CATS.join(", ")}${fromQueue || cli ? "" : ` (this post was planned as "${TARGET}"; use it unless it clearly does not fit)`}
The title must not open with the same words or pattern as any of these recent titles:
${recentList}${kw ? `
Primary search query: "${kw.primary.query}". The title must contain its key phrase near the start (drop filler like "how do I"), and the description must use its wording, so Google bolds the match.` : ""}`;
const metaUsr = `Topic: ${topic}\n\nArticle:\n${stripTags(inner).slice(0, 2500)}`;
let metaOut = await claudeJson(metaSys, metaUsr);
const titleClash = metaOut?.title && tooSimilar(metaOut.title);
if (titleClash) {
  console.log(`Title too close to "${titleClash.title}", retrying:`, metaOut.title);
  const again = await claudeJson(metaSys, `${metaUsr}\n\nRejected title (too close to "${titleClash.title}"): ${metaOut.title}. Write a clearly different one.`);
  if (again?.title) metaOut = again;
}

const fallbackTitle = topic.charAt(0).toUpperCase() + topic.slice(1);
const title = (metaOut?.title || fallbackTitle).trim().replace(/^["']|["']$/g, "");

// Cut at a sentence or word boundary, never mid-word: a raw slice() previously
// left descriptions like "...attributed revenue. Excep" in the page, which
// Google shows verbatim in the snippet and kills CTR.
function cleanDesc(s, max = 158) {
  s = s.trim().replace(/^["']|["']$/g, "");
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const sentence = cut.match(/^.*[.!?](?=\s|$)/);
  if (sentence && sentence[0].length > max * 0.5) return sentence[0];
  return cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:—-]$/, "") + "…";
}
const desc = cleanDesc(metaOut?.description || stripTags(inner).slice(0, 300));
const category = CATS.includes(metaOut?.category) ? metaOut.category : "Data engineering";

const M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const _d = new Date();
const date = `${_d.getDate()} ${M[_d.getMonth()]} ${_d.getFullYear()}`;
const isoDate = _d.toISOString().slice(0, 10);
const mins = Math.max(1, Math.round(stripTags(inner).split(/\s+/).filter(Boolean).length / 200));
console.log("title:", title, "| category:", category, "| read:", mins, "min");

// Diagram: the model supplies only content, scripts/diagram.mjs owns the layout,
// so a malformed spec means no diagram rather than a broken one.
let figure = "";
const spec = await claudeJson(
  `You design one diagram for a blog post by Twinslytics, ${NICHE}.\n${DIAGRAM_SCHEMA}`,
  `Topic: ${topic}\n\nArticle:\n${stripTags(inner).slice(0, 2500)}`);
figure = renderDiagram(spec) || "";
console.log("diagram:", figure ? spec.type : "none");

const arts = readPosts();
const [pillarFile, pillarLabel] = PILLARS[category] || PILLARS["Data engineering"];
const links = [
  `    <li><a href="/${stripHtml(pillarFile)}">${esc(pillarLabel)}</a></li>`,
  ...relatedTo(category, arts, 2).map(a => `    <li><a href="/${stripHtml(a.file)}">${esc(a.title)}</a></li>`),
];
const furtherReading = `\n  <h2>Further reading</h2>\n  <ul>\n${links.join("\n")}\n  </ul>\n`;

const tpl = fs.readFileSync(TEMPLATE, "utf-8");
let html = tpl
  .replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(title)} — Twinslytics</title>`)
  .replace(/(name="description" content=")[^"]*(")/, (_, a, b) => a + escAttr(desc) + b)
  .replace(/(canonical" href=")[^"]*(")/, (_, a, b) => a + url + b)
  .replace(/(og:url" content=")[^"]*(")/, (_, a, b) => a + url + b)
  .replace(/(og:title" content=")[^"]*(")/, (_, a, b) => a + escAttr(title) + b)
  .replace(/(og:description" content=")[^"]*(")/, (_, a, b) => a + escAttr(desc) + b)
  .replace(/("headline":")[^"]*(")/, (_, a, b) => a + escAttr(title) + b)
  .replace(/("datePublished":")[^"]*(")/, (_, a, b) => a + isoDate + b)
  .replace(/("mainEntityOfPage":")[^"]*(")/, (_, a, b) => a + url + b)
  .replace('<span class="eyebrow">Attribution</span>', `<span class="eyebrow">${esc(category)}</span>`);

// The JSON-LD description is a separate field from the meta tag; replace it after
// the meta tag above so the two stay in sync.
html = html.replace(/("description":")[^"]*(")/, (_, a, b) => a + escAttr(desc) + b);

// The template's breadcrumb still names itself; retarget its last item to this post.
html = html.replace(
  /("position":\s*3,\s*"name":\s*")[^"]*("\s*,\s*"item":\s*")[^"]*(")/,
  `$1${escAttr(title)}$2${url}$3`
);

const head = html.slice(0, html.indexOf("<h1>"));
const tail = html.slice(html.indexOf("</article>"));
const body = `<h1>${esc(title)}</h1>\n`
  + `  <div class="artmeta">${date} · ${mins} min read · Twinslytics<span class="artviews"></span></div>\n\n`
  + (figure ? figure + "\n\n" : "")
  + `  ${inner}\n`
  + furtherReading;
// FAQ structured data from the FAQ section, so search and AI answers can lift the Q&A.
let faqLd = "";
const faqPart = inner.split(/<h2>\s*FAQ\s*<\/h2>/i)[1];
if (faqPart) {
  const qa = [...faqPart.matchAll(/<p>\s*<strong>([\s\S]*?)<\/strong>\s*<\/p>\s*<p>([\s\S]*?)<\/p>/g)]
    .map(m => ({ "@type": "Question", name: stripTags(m[1]), acceptedAnswer: { "@type": "Answer", text: stripTags(m[2]) } }));
  if (qa.length) faqLd = `<script type="application/ld+json">\n${JSON.stringify({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: qa }).replace(/</g, "\\u003c")}\n</script>\n`;
  console.log("FAQ items:", qa.length);
}
fs.writeFileSync(file, head + body + (faqLd ? tail.replace("</body>", () => faqLd + "</body>") : tail));
console.log("Wrote", file);

// Blog grid, filters, guide lists and counts are all rebuilt from the posts.
try { sync(); } catch (e) { console.error("sync skip:", e.message); }

try {
  let sm = fs.readFileSync("sitemap.xml", "utf-8");
  const entry = `  <url><loc>${url}</loc><changefreq>yearly</changefreq><priority>0.6</priority></url>\n`;
  if (!sm.includes(stripHtml(file))) {
    sm = sm.replace("</urlset>", entry + "</urlset>");
    fs.writeFileSync("sitemap.xml", sm);
    console.log("Sitemap updated");
  }
} catch (e) { console.error("sitemap skip:", e.message); }

consume();
console.log("Done.");
