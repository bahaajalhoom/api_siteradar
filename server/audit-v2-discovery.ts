import { XMLParser, XMLValidator } from "fast-xml-parser";
import robotsParser from "robots-parser";
import type { AuditPage, AuditResource } from "../lib/types.ts";
import { auditV2RuleVersion, type AuditV2Check } from "../lib/audit-v2.ts";

const parseRobots = robotsParser as unknown as (url:string, body:string) => {isAllowed(url:string,agent:string):boolean|undefined};
const isHtml = (r: AuditResource) => /text\/html|application\/xhtml/i.test(r.contentType) || /<\s*(?:!doctype\s+html|html|body)\b/i.test(r.content);
const xmlParser = new XMLParser({ignoreAttributes:false,parseTagValue:false,processEntities:true});
const namespace = "http://www.sitemaps.org/schemas/sitemap/0.9";
export const auditV2SitemapDeclarations = (text: string) => [...text.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map(m=>m[1]);
function web(value: unknown, origin?: string) {
  if (typeof value !== "string" || !URL.canParse(value,origin)) return null;
  const url = new URL(value, origin);
  return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
}
function validLastmod(raw: string) {
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(raw)) return false;
  const date = new Date(raw);
  const day = new Date(raw.slice(0,10));
  return Number.isFinite(+date) && Number.isFinite(+day) && day.toISOString().slice(0,10) === raw.slice(0,10);
}

export function auditV2Discovery(origin:string, resources:AuditResource[], pages:AuditPage[], sitemapTargets:ReadonlySet<string> = new Set()) {
  const checks: AuditV2Check[] = [];
  const byUrl = new Map(pages.map(page=>[page.url,page]));
  const eligible = pages.map(page=>page.url);
  const entries = new Set(sitemapTargets);
  const seenSitemapEntries = new Set<string>();
  const sitemapResources = resources.filter(r=>r.path !== "/robots.txt" && !r.path.startsWith("/llms"));
  function add(r:AuditResource, ruleId:string, title:string, status:AuditV2Check["status"], severity:AuditV2Check["severity"],
    observedValue:string, recommendation:string, affectedUrls:string[] = [], rootCauseGroup?:string) {
    const geo = r.path.startsWith("/llms") || ruleId.startsWith("GEO-");
    checks.push({ruleId,category:geo?"geo":"technical",title,description:title,status,severity,scope:affectedUrls.length?"url":"site",
      affectedUrls,eligibleUrls:affectedUrls.length?eligible:[],evidence:[{url:r.url,observedValue}],impact:geo?"ai_discovery":"indexing",
      confidence:status==="needs_review"?0.5:status==="unknown"?0:1,recommendation,estimatedEffort:"small",
      dedupeKey:`${ruleId}:${r.path}`,rootCauseGroup,ruleVersion:auditV2RuleVersion,source:"HTTP · discovery files"});
  }
  for (const r of resources) {
    if (r.path.startsWith("/llms")) {
      if (!r.available) {
        add(r,"GEO-LLMS-TXT-OPTIONAL-MISSING","Optional discovery file unavailable",r.status===404||r.status===410?"not_applicable":"unknown","notice",
          `HTTP ${r.status || "unavailable"}`,"An optional Markdown guide can link to authoritative public pages where useful.");
        continue;
      }
      if (isHtml(r) || !/^#\s+\S/m.test(r.content)) {
        add(r,"GEO-LLMS-TXT-INVALID","Discovery file has unexpected content","observed","low",isHtml(r)?"HTTP returned HTML":"No Markdown heading",
          "Serve a Markdown document with a descriptive heading at this route.");
        continue;
      }
      const links = [...r.content.matchAll(/\[[^\]\n]+\]\(([^\s)]+)\)/g)].map(m=>m[1]);
      const bad = links.flatMap(value=>{
        const url = web(value,r.url);
        if (!url) return [value];
        url.hash="";
        const observed = byUrl.get(url.href);
        return observed && [404,410].includes(observed.status) ? [`${value} (HTTP ${observed.status})`] : [];
      });
      if (bad.length) add(r,"GEO-LLMS-TXT-BROKEN-LINK","Invalid or broken discovery link","observed","low",bad.slice(0,5).join("\n"),
        "Replace the listed destination with a working public source and recheck it.");
      if (/\b(?:lorem ipsum|example\.(?:com|test)|your[- ](?:website|company|domain)|todo)\b/i.test(r.content))
        add(r,"GEO-LLMS-TXT-PLACEHOLDER","Discovery file may contain template text","needs_review","low","A standard placeholder pattern matched.",
          "Confirm whether this is sample text and replace placeholders with verified names and destinations.");
      if (!bad.length) add(r,"GEO-LLMS-LINK-COVERAGE","Discovery link verification","unknown","notice",
        `${links.length} Markdown links found; only audited destinations have an observed status.`,"Verify unvisited destinations manually.");
      continue;
    }
    if (r.path === "/robots.txt") {
      if (!r.available) {
        add(r,"SEO-ROBOTS-FETCH","robots.txt unavailable",r.status===404||r.status===410?"not_applicable":"observed",
          r.status>=500?"high":"notice",`HTTP ${r.status || "unavailable"}`,"Check how the origin serves robots.txt and confirm intentional directives.");
        continue;
      }
      const directives = r.content.replace(/^\uFEFF/,"").split(/\r?\n/).map(line=>line.replace(/#.*/,"").trim()).filter(Boolean);
      if (isHtml(r) || directives.some(line=>!/^[-\w]+\s*:/.test(line)) ||
          (directives.some(line=>/^(allow|disallow)\s*:/i.test(line)) && !directives.some(line=>/^user-agent\s*:\s*\S+/i.test(line)))) {
        add(r,"SEO-ROBOTS-PARSE-FAILED","robots.txt contains unexpected syntax","observed","medium",isHtml(r)?"HTML response":"Malformed directive or missing user-agent group.",
          "Serve crawler rules as plain text with intentional user-agent groups.");
        continue;
      }
      const parser = parseRobots(r.url,r.content);
      const important = [...new Set([`${origin}/`, ...pages.filter(p=>p.indexable).map(p=>p.url)])];
      const blocked = important.filter(url=>parser.isAllowed(url,"Googlebot")===false);
      if (blocked.length) add(r,"SEO-ROBOTS-IMPORTANT-BLOCK","Googlebot is disallowed on observed public candidates","observed",
        blocked.includes(`${origin}/`)?"high":"medium",`Googlebot disallowed on ${blocked.length} URL(s).`,
        "Confirm whether these public URLs should be crawled before editing Googlebot directives.",blocked,"googlebot-crawl-policy");
      else add(r,"SEO-ROBOTS-POLICY","Googlebot crawl rules checked","passed","low","No Googlebot disallow for the tested public candidates.","Maintain intentional rules.");
      const searchBots = ["OAI-SearchBot","PerplexityBot","Claude-SearchBot"];
      const blockedBots = searchBots.filter(bot=>parser.isAllowed(`${origin}/`,bot)===false);
      if(blockedBots.length) add(r,"GEO-CRAWL-ACCESS-LIMITED","Search-oriented AI crawler rules exclude the homepage","needs_review","low",
        blockedBots.join(", "),"Confirm the intended search crawler policy. Keep intentional restrictions and distinguish search from training agents.",
        blocked.includes(`${origin}/`)?[ `${origin}/` ]:[],blocked.includes(`${origin}/`)?"googlebot-crawl-policy":undefined);
      const declarations = auditV2SitemapDeclarations(r.content);
      if (!declarations.length) add(r,"SEO-ROBOTS-SITEMAP-DECLARATION-MISSING","No sitemap declaration in robots.txt","needs_review","notice",
        "No Sitemap directive was found.","If useful, declare the canonical sitemap or submit it through Search Console.");
      if (declarations.some(value=>!web(value))) add(r,"SEO-ROBOTS-SITEMAP-DECLARATION-INVALID","Invalid sitemap URL in robots.txt",
        "observed","low","At least one Sitemap directive lacks an absolute HTTP(S) URL.","Use an absolute URL for each sitemap declaration.");
      continue;
    }
    if (!r.available) {
      if (r.path === "/sitemap.xml" && sitemapResources.some(other=>other!==r && other.available)) continue;
      add(r,"SEO-SITEMAP-FETCH-FAILED","Sitemap could not be collected",r.status===404||r.status===410?"needs_review":"unknown",
        "notice",`HTTP ${r.status || "unavailable"}`,"Verify the intended sitemap URL and publish an accessible sitemap if useful.");
      continue;
    }
    if (isHtml(r) || /<!DOCTYPE|<!ENTITY/i.test(r.content) || XMLValidator.validate(r.content)!==true) {
      add(r,"SEO-SITEMAP-MALFORMED","Sitemap XML is malformed","observed","medium","Expected well-formed sitemap XML without a DTD.",
        "Repair the XML and serve it from the sitemap route.");
      continue;
    }
    const parsed = xmlParser.parse(r.content);
    const root = parsed.urlset ?? parsed.sitemapindex;
    const entry = parsed.sitemapindex ? "sitemap" : "url";
    if (!root || root["@_xmlns"]!==namespace || typeof root!=="object") {
      add(r,"SEO-SITEMAP-MALFORMED","Sitemap root or namespace is invalid","observed","medium","Expected urlset or sitemapindex in the sitemap namespace.",
        "Use a Sitemaps protocol root element and namespace.");
      continue;
    }
    const list = root[entry] == null ? [] : Array.isArray(root[entry]) ? root[entry] : [root[entry]];
    if (!list.length || list.length > 50_000) add(r,"SEO-SITEMAP-ENTRY-LIMIT","Sitemap entry count requires attention","observed","low",
      `${list.length} entries`,"Use a non-empty sitemap and at most 50,000 entries per document.");
    const invalid:string[] = [];
    for (const row of list) {
      const url = web(row?.loc);
      if (!url || url.origin !== origin || url.hash || seenSitemapEntries.has(`${entry}:${url.href}`)) {
        if(invalid.length<5) invalid.push(`Invalid, duplicate, or outside the crawl scope: ${String(row?.loc)}`);
        continue;
      }
      seenSitemapEntries.add(`${entry}:${url.href}`);
      if (entry==="url") entries.add(url.href);
      if (row.lastmod && !validLastmod(String(row.lastmod)) && invalid.length<5) invalid.push(`Invalid lastmod: ${row.lastmod}`);
    }
    if (invalid.length) add(r,"SEO-SITEMAP-URL-INVALID","Sitemap entries need correction","observed","low",invalid.join("\n"),
      "Use unique, absolute canonical URLs and valid modification dates. Verify authorized cross-host submissions separately.");
    else if (list.length) add(r,"SEO-SITEMAP-SYNTAX","Sitemap syntax and entry format checked","passed","low",`${list.length} entries; status evaluated only on crawled destinations.`,"Maintain canonical sitemap entries.");
  }
  const sitemap = sitemapResources.find(resource=>resource.available);
  if (sitemap) {
    const problems = [...entries].flatMap(url=>{
      const page = byUrl.get(url);
      if(!page) return [];
      const canonical = web(page.canonical,url);
      return page.status<200 || page.status>=300 || !page.indexable || canonical && canonical.href!==url ? [url] : [];
    });
    if (problems.length) add(sitemap,"SEO-SITEMAP-URL-NONINDEXABLE","Observed sitemap URL is non-indexable or noncanonical","observed","medium",
      `${problems.length} audited sitemap targets have a response, indexability or canonical conflict.`,
      "Keep the preferred public indexable target in the sitemap. Check the page and its canonical or indexing directives.",problems);
    const untested = [...entries].filter(url=>!byUrl.has(url)).length;
    if (untested) add(sitemap,"SEO-SITEMAP-TARGET-COVERAGE","Some sitemap targets were outside the audited sample","unknown","notice",
      `${untested} sitemap URLs did not have analyzed HTML.`,"Inspect remaining targets in a wider scan.");
  }
  return checks;
}
