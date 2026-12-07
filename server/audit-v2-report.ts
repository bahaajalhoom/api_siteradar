import { auditV2RuleVersion, consolidateAuditV2Checks, scoreAuditV2,
  type AuditV2Check, type AuditV2PageInput, type AuditV2Report, type AuditV2VisibilityQuery } from "../lib/audit-v2.ts";
import { summarizePerformance } from "../lib/performance-summary.ts";
import { googleAiModeEngine, platformAnswerEngines } from "../lib/audit-observed-visibility.ts";
import type { Audit, RankRecord } from "../lib/types.ts";

export function auditV2Mode(value = process.env.AUDIT_V2_MODE ?? "visible"): "visible" | "shadow" | undefined {
  return value === "visible" || value === "shadow" ? value : undefined;
}

export function createAuditV2Capture(mode = auditV2Mode()) {
  const pages: AuditV2PageInput[] = [];
  let bytes = 0;
  let excluded = 0;
  return {
    mode, pages,
    get excluded() { return excluded; },
    record(page: AuditV2PageInput) {
      if (!mode) return;
      const size = Buffer.byteLength(page.html) + Buffer.byteLength(page.originalHtml ?? "");
      if (size > 512_000 || bytes + size > 24_000_000 || pages.length >= 250) {
        excluded++;
        return;
      }
      bytes += size;
      pages.push(page);
    },
  };
}

const publicLink = (value:string) => {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  url.hash = "";
  return url;
};
const provider = (rank: RankRecord) => rank.provider === "dataforseo" ? "DataForSEO" : "SerpApi";
const observedAt = (rank: RankRecord) => Number.isFinite(Date.parse(rank.checkedAt));
const fold = (value:string) => value.normalize("NFC").trim().replace(/\s+/g," ").toLowerCase();
const redact = (value: string | undefined, limit = 300) => value?.slice(0, 2500)
  .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,"[redacted email]")
  .replace(/([?&](?:access[_-]?token|token|password|passwd|secret|api[_-]?key|session|signature)=)[^&#\s]+/gi,"$1[redacted]")
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,"").slice(0,limit);

function summarizeVisibility(audit: Audit, aiModeQueries: AuditV2VisibilityQuery[] = []) {
  const saved = audit.synthetic ? [] : audit.rankings ?? [];
  const unique = new Map<string,RankRecord>();
  for (const rank of saved) {
    if (!observedAt(rank) || !audit.config.keywords.includes(rank.phrase)) continue;
    if (rank.context?.queryDisplayed && fold(rank.context.queryDisplayed) !== fold(rank.phrase)) continue;
    const key = JSON.stringify([provider(rank),rank.phrase]);
    if (!unique.has(key) || Date.parse(rank.checkedAt) > Date.parse(unique.get(key)!.checkedAt)) unique.set(key,rank);
  }
  const ranks = [...unique.values()];
  const organic = ranks.filter(rank=>!rank.error && rank.results.length>0);
  const measured = ranks.filter(rank=>rank.answers?.aiOverview.state==="observed");
  const home = new URL(audit.url).hostname.replace(/^www\./,"");
  const relevant = (url:URL) => {
    const observed = url.hostname.replace(/^www\./,"");
    return observed===home || observed.endsWith(`.${home}`);
  };
  const pageKey = (url:URL) => url.host.replace(/^www\./,"") + url.pathname + url.search;
  const audited = new Set(audit.pages.flatMap(page=>{const url=publicLink(page.url); return url?[pageKey(url)]:[];}));
  const measuredLinks = (rank:RankRecord) => {
    const overview=rank.answers?.aiOverview;
    return overview?.state==="observed" ? [...new Map(overview.links.flatMap(link=>{
      const url=publicLink(link); return url?[[pageKey(url),url] as const]:[];
    })).values()] : [];
  };
  const queryLinks = measured.map(measuredLinks);
  const citationRates = measured.length ? {
    tested:measured.length,
    citedDomain:queryLinks.filter(links=>links.some(relevant)).length,
    citedAuditedPage:queryLinks.filter(links=>links.some(url=>relevant(url) && audited.has(pageKey(url)))).length,
    citations:queryLinks.flat().length,siteCitations:queryLinks.flat().filter(relevant).length,
  } : undefined;
  function summary(records: RankRecord[]) {
    return {observations:records.length,latestAt:records.map(rank=>rank.checkedAt)
      .sort((a,b)=>Date.parse(b)-Date.parse(a))[0] ?? null,sources:[...new Set(records.map(provider))]};
  }
  return {
    organic:summary(organic), ai:summary(measured), citationRates,
    aiQueries:[...ranks.filter(rank=>rank.answers || rank.error).map(rank=>{
      const result=rank.answers?.aiOverview;
      const links=measuredLinks(rank);
      return {phrase: redact(rank.phrase,120) ?? "", provider:provider(rank), engine:"Google AI Overview",
        checkedAt:rank.checkedAt, language:audit.config.language, device:audit.config.device,
        market:rank.context?.locationUsed ?? rank.context?.requestedLocation ?? audit.config.country,
        state:rank.error && !result?"provider_unavailable" as const:
          result?.state === "observed" ? links.length ? "citations_observed" as const : "no_citations_returned" as const :
          result?.state === "sources_unavailable" ? "data_incomplete" as const : "feature_not_returned" as const,
        citations:links.length, siteCitations:links.filter(relevant).length};
    }), ...(!audit.synthetic ? aiModeQueries.filter(row => row.engine === googleAiModeEngine || platformAnswerEngines.some(engine=>engine===row.engine)).slice(0,5) : [])],
  };
}

function note(ruleId:string, category:AuditV2Check["category"], title:string, description:string, source:string): AuditV2Check {
  return {ruleId,category,title,description,source,ruleVersion:auditV2RuleVersion,
    severity:"notice",status:"unknown",scope:"site",affectedUrls:[],eligibleUrls:[],
    evidence:[{observedValue:description}],confidence:0,dedupeKey:ruleId,
    impact:"unknown",recommendation:"Review this area with a compatible source before drawing a conclusion.",estimatedEffort:"unknown"};
}

function retainEvidence(check: AuditV2Check): AuditV2Check {
  return {...check, title:redact(check.title,180) ?? "", description:redact(check.description,550) ?? "",
    recommendation:redact(check.recommendation,800) ?? "",
    affectedUrls:check.affectedUrls.map(url=>redact(url,2048)!),eligibleUrls:check.eligibleUrls.map(url=>redact(url,2048)!),
    evidence:check.evidence.slice(0,12).map(e=>({url:redact(e.url,2048),selector:redact(e.selector,150),
      observedValue:redact(e.observedValue),expectedValue:redact(e.expectedValue),excerpt:redact(e.excerpt)}))};
}

export function buildAuditV2Report(audit:Audit, collected:AuditV2PageInput[], inputChecks:AuditV2Check[], measuredAt:string,
  options:{mode?:"visible"|"shadow";captureExcluded?:number;previousAuditId?:string;semantic?:AuditV2Report["semantic"];
    assessments?:AuditV2Report["assessments"]; aeoCoverage?:AuditV2Report["aeoCoverage"]; fieldPerformance?:AuditV2Report["fieldPerformance"]; effectivePageLimit?:number; crawlSeconds?:number; aiModeQueries?:AuditV2VisibilityQuery[]} = {}): AuditV2Report {
  const coverage = audit.crawlCoverage;
  const publicPages = audit.pages.filter(page=>page.status>=200 && page.status<300 && page.indexable);
  const sampleUrls = [...new Set([...audit.pages,...collected].map(p=>redact(p.url,2048)!))];
  const measurements = audit.performanceCoverage?.measurements.flatMap(row=>row.report ?? [])
    ?? (audit.performance ? [audit.performance] : []);
  const successful = [...new Map(measurements.filter(row=>row.source==="Lighthouse" && Number.isFinite(row.score) &&
    row.device.toLowerCase()===audit.config.device.toLowerCase()).map(row=>[row.url,row])).values()];
  const lighthouse = successful.length ? Math.round(successful.reduce((sum,row)=>sum+row.score,0)/successful.length) : undefined;
  const checks = [...inputChecks];
  if (!options.fieldPerformance) checks.push(note("PERF-FIELD-DATA","performance","Field performance was not measured",
    "Lighthouse represents a lab run. CrUX user-experience data was unavailable or untested.", "CrUX"));
  else if ([options.fieldPerformance.lcp,options.fieldPerformance.inp,options.fieldPerformance.cls].some(value=>value===null))
    checks.push(note("PERF-FIELD-PARTIAL","performance","Some Core Web Vitals were unavailable",
      "The returned CrUX field record omitted one or more requested percentiles.", "CrUX"));
  if(!options.semantic) checks.push(note("CONTENT-SEMANTIC-COVERAGE","content","Content quality dimensions were not measured",
    "Intent satisfaction, originality, factual support and usefulness require grounded review.", "Semantic review"));
  if(!successful.length) checks.push(note("PERF-LIGHTHOUSE","performance","Lighthouse measurement unavailable",
    "No successful Lighthouse report was saved for the selected device.", "Lighthouse"));
  else checks.push({
    ...note("PERF-LIGHTHOUSE","performance","Lighthouse lab samples saved",
      `${successful.length} Lighthouse lab sample(s) for ${audit.config.device}`, "Lighthouse"),
    status:"passed",scope:"url",confidence:1,eligibleUrls:successful.map(row=>row.url),
    evidence:successful.slice(0,12).map(row=>({url:row.url,observedValue:`Score ${row.score}; ${row.measuredAt}`})),
  });
  if((options.captureExcluded ?? 0)>0) checks.push(note("CRAWL-V2-EVIDENCE-LIMIT","technical","Some fetched pages exceeded v2 evidence limits",
    `${options.captureExcluded} HTML responses were skipped by the v2 analysis budget; the v1 crawler still recorded its own observations.`,"Crawl ledger"));
  for (const [category, ruleId, title, description] of [
    ["aeo","AEO-QUESTION-COVERAGE","Not enough question data","No suitable question and answer evidence was evaluated."],
    ["geo","GEO-READINESS-COVERAGE","GEO readiness evidence is incomplete","Discovery files alone do not establish entity or content readiness."],
    ["aio","AIO-SOURCE-COVERAGE","Citation quality evidence is incomplete","No applicable on-page citation quality evidence was evaluated."],
  ] as const) {
    if(!checks.some(check=>check.category===category && check.scope!=="site" && ["observed","passed","needs_review"].includes(check.status)))
      checks.push(note(ruleId,category,title,description,"HTML sample"));
  }
  const siteCoverage = null; // Discovered URLs are an inventory sample, never proof of the whole site.
  const boundedChecks = consolidateAuditV2Checks(checks.map(retainEvidence));
  const aliases = new Set(collected.flatMap(page=>page.redirectChain?.filter(url=>url!==page.url) ?? []));
  const indexableCandidates = new Set(publicPages.map(page=>page.url));
  const normalizedCanonical = (page: Audit["pages"][number]) =>
    page.canonical && URL.canParse(page.canonical,page.url) ? new URL(page.canonical,page.url).href : null;
  const canonicalAliases = publicPages.filter(page=>{
    const canonical = normalizedCanonical(page);
    return canonical && canonical!==page.url && indexableCandidates.has(canonical);
  }).length;
  const performanceEligible = audit.performanceCoverage?.eligible ?? (successful.length || undefined);
  const scoringInputs = {sampleUrls,siteCoverage,lab:lighthouse,performanceEligible};
  const metrics = scoreAuditV2({checks:boundedChecks,...scoringInputs});
  const visibility = summarizeVisibility(audit, options.aiModeQueries);
  const performanceSample = summarizePerformance(audit);
  return {
    auditVersion:"2",ruleVersion:auditV2RuleVersion,measuredAt,mode:options.mode ?? "visible",...metrics,checks:boundedChecks,scoringInputs,
    crawl:{discovered:coverage?.discovered ?? null,analyzed:audit.pages.length,eligible:publicPages.length-canonicalAliases,coverage:siteCoverage,
      sampleCoverage:coverage?.discovered && !coverage.inventoryLimited && coverage.checked!=null ? coverage.checked/coverage.discovered : null,
      startUrl:redact(audit.url,2048),end:coverage?.end,inventoryLimited:coverage?.inventoryLimited,
      limits:{pages:options.effectivePageLimit ?? audit.config.maxPages,depth:audit.config.maxDepth ?? null,seconds:options.crawlSeconds},
      skipped:coverage?.skipped?.map(row=>({...row,examples:row.examples.map(url=>redact(url,2048)!)})) ?? [],
      excluded:{canonicalAliases,redirectAliases:aliases.size,failedOrNonHtml:coverage?.skipped?.filter(row=>row.reason==="non_html"||row.reason==="request_failed")
        .reduce((sum,row)=>sum+row.count,0) ?? 0,non2xxHtml:audit.pages.filter(page=>page.status<200||page.status>=300).length,
        v2HtmlBudget:options.captureExcluded ?? 0,browserRenderFailures:coverage?.renderFailures ?? 0}},
    visibility,baseline:{score:audit.score,scores:audit.scores.map(({category,value})=>({category,value}))},
    previousAuditId:options.previousAuditId,semantic:options.semantic,assessments:options.assessments,aeoCoverage:options.aeoCoverage,fieldPerformance:options.fieldPerformance,
    performance:successful.length ? {source:"Lighthouse",kind:"lab",device:audit.config.device,measured:successful.length,
      eligible:performanceEligible ?? successful.length,min:Math.min(...successful.map(row=>row.score)),max:Math.max(...successful.map(row=>row.score)),
      measuredAt:successful.map(row=>row.measuredAt).sort().at(-1)!,accessibility:performanceSample.accessibility?.mean}:undefined,
  };
}
