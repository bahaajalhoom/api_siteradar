export const auditV2RuleVersion = "2.0.0";
const weights = {technical:25, content:25, on_page:15, performance:15, aeo:10, geo:10, aio:0} as const;
const severityPoints = {critical:20, high:10, medium:5, low:2, notice:0} as const;
export type AuditV2Category = keyof typeof weights;
export type AuditV2Check = {
  ruleId: string;
  category: AuditV2Category;
  title: string;
  description: string;
  severity: keyof typeof severityPoints;
  status: "observed" | "needs_review" | "unknown" | "not_applicable" | "passed";
  scope: "url" | "template" | "site";
  affectedUrls: string[];
  eligibleUrls: string[];
  evidence: {url?:string; selector?:string; observedValue?:string; expectedValue?:string; excerpt?:string}[];
  impact: "indexing" | "ranking" | "content" | "ux" | "ai_discovery" | "compliance" | "unknown";
  confidence: number;
  recommendation: string;
  estimatedEffort: "small" | "medium" | "large" | "unknown";
  dedupeKey: string;
  rootCauseGroup?: string;
  ruleVersion: string;
  source: string;
};
export type AuditV2PageInput = {
  url: string; status: number; html: string; originalHtml?: string; robotsHeader?: string | string[]; redirectChain?: string[];
};
type ScoreState = "insufficient" | "provisional" | "measured";
type Visibility = {observations:number; latestAt:string|null; sources:string[]};
export type AuditV2VisibilityQuery = {
  phrase: string; provider: string; engine: string; checkedAt: string;
  language: string; device: string; market: string; state: string; citations: number; siteCitations: number;
  sourceLinks?: string[];
  model?: string;
  queryKind?: "named_domain" | "user_topic";
};
type SemanticRating = {quote:string; confidence:number; score:number};
export type AuditV2SemanticPage = {
  url:string;
  classification:{pageType:string; intent:string; quote:string; confidence:number} | null;
  content:(SemanticRating & {dimension:string})[];
  aeo:(SemanticRating & {question:string}) | null;
  geo:SemanticRating | null;
  aio:SemanticRating | null;
};
export type AuditV2Report = {
  auditVersion: "2";
  ruleVersion: string;
  measuredAt: string;
  mode?: "shadow" | "visible";
  overall: {score:number|null; state:ScoreState; availableWeight:number};
  categories: {category:AuditV2Category; score:number|null; state:ScoreState; coverage:number|null;
    confidence:"low"|"medium"|"high"|null; eligiblePages:number; affectedPages:number; impactingIssues:number; unknownRules:string[]; source:string}[];
  checks: AuditV2Check[];
  scoringInputs?: Omit<Parameters<typeof scoreAuditV2>[0], "checks">;
  crawl: {discovered:number|null; analyzed:number; eligible:number; coverage:number|null; end?:string;
    limits:{pages:number;depth:number|null;seconds?:number}; sampleCoverage?:number|null; startUrl?:string; inventoryLimited?:boolean; skipped:{reason:string;count:number;examples:string[]}[]; excluded?:Record<string,number>};
  visibility: {organic:Visibility; ai:Visibility; citationRates?: {tested:number; citedDomain:number; citedAuditedPage:number; citations:number; siteCitations:number}; aiQueries?: AuditV2VisibilityQuery[]};
  baseline: {score:number|null; scores:{category:string;value:number|null}[]};
  assessments?: AuditV2SemanticPage[];
  aeoCoverage?: {questionPages:number; candidates:number; missingNearby:number; vagueCandidates:number;
    rated:number; good:number; moderate:number; weak:number};
  semantic?: {provider:string; model:string; promptVersion:string; reviewedAt:string};
  previousAuditId?: string;
  fieldPerformance?: {source:"CrUX";kind:"field";origin:string;formFactor:"PHONE"|"DESKTOP";from:string;to:string;
    lcp:number|null;inp:number|null;cls:number|null};
  performance?: {source:"Lighthouse"; kind:"lab"; device:string; measured:number; eligible:number; min:number; max:number; measuredAt:string; accessibility?:number};
};
const clamp = (value:number, max:number) => Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : 0;
const unique = <T>(values: T[]) => [...new Set(values)];
const isIssue = (check: AuditV2Check) => check.status === "observed" || check.status === "needs_review";
const evaluated = (check: AuditV2Check) => isIssue(check) || check.status === "passed";
const confidenceOf = (check: AuditV2Check) => Math.min(check.status === "needs_review" ? 0.6 : 1, clamp(check.confidence, 1));
const priority = {indexing:0, ux:1, content:2, ranking:2, ai_discovery:3, compliance:3, unknown:4};
const effort = {small:0, medium:1, large:2, unknown:3};
const statusOrder = {observed:0, needs_review:1, unknown:2, not_applicable:3, passed:4};

export function consolidateAuditV2Checks(checks: AuditV2Check[]) {
  const groups = new Map<string, AuditV2Check>();
  for (const check of checks) {
    const key = JSON.stringify([check.category, check.status, check.scope, check.dedupeKey, check.ruleVersion]);
    const current = groups.get(key);
    const representative = !current || severityPoints[check.severity] * confidenceOf(check) > severityPoints[current.severity] * confidenceOf(current) ? check : current;
    groups.set(key, {
      ...representative,
      confidence: confidenceOf(representative),
      affectedUrls: unique([...(current?.affectedUrls ?? []), ...check.affectedUrls]),
      eligibleUrls: unique([...(current?.eligibleUrls ?? []), ...check.eligibleUrls]),
      evidence: [...(current?.evidence ?? []), ...check.evidence].slice(0, 12),
    });
  }
  return [...groups.values()].sort((a,b) => statusOrder[a.status]-statusOrder[b.status] ||
    priority[a.impact]-priority[b.impact] || severityPoints[b.severity]-severityPoints[a.severity] ||
    b.affectedUrls.length-a.affectedUrls.length || b.confidence-a.confidence ||
    effort[a.estimatedEffort]-effort[b.estimatedEffort] || a.ruleId.localeCompare(b.ruleId));
}

function affected(check: AuditV2Check, urls: Set<string>) {
  const eligible = new Set(check.eligibleUrls.filter(url => urls.has(url)));
  return {eligible, urls: new Set(check.affectedUrls.filter(url => eligible.has(url)))};
}

export function scoreAuditV2({checks, sampleUrls, siteCoverage, lab, performanceEligible}: {
  checks: AuditV2Check[]; sampleUrls:string[]; siteCoverage:number|null; lab?:number; performanceEligible?:number;
}): Pick<AuditV2Report,"overall"|"categories"> {
  const sample = new Set(sampleUrls);
  const deduped = consolidateAuditV2Checks(checks);
  const rootCauses = new Map<string,{check:AuditV2Check; penalty:number}>();
  for (const check of deduped.filter(isIssue)) {
    if (check.category === "performance") continue;
    const group = check.rootCauseGroup ?? check.dedupeKey;
    const pages = affected(check, sample);
    const scope = check.scope === "site" ? 1 : pages.eligible.size ? pages.urls.size / pages.eligible.size : 0;
    const penalty = severityPoints[check.severity] * scope * check.confidence;
    const key = JSON.stringify([check.category === "aio" ? "aio" : "core", group]);
    const existing = rootCauses.get(key);
    if (penalty > (existing?.penalty ?? 0)) rootCauses.set(key, {check, penalty});
  }
  const categories = (Object.keys(weights) as AuditV2Category[]).map((category): AuditV2Report["categories"][number] => {
    const relevant = deduped.filter(check => check.category === category);
    const assessed = relevant.filter(evaluated);
    const eligible = new Set(relevant.flatMap(check => check.eligibleUrls.filter(url => sample.has(url))));
    const tested = new Set(assessed.flatMap(check => check.eligibleUrls.filter(url => sample.has(url))));
    const penalties = [...rootCauses.values()].filter(issue => issue.check.category === category);
    const affectedPages = new Set(relevant.filter(isIssue).flatMap(check => [...affected(check, sample).urls])).size;
    const unknownRules = unique(relevant.filter(check => check.status === "unknown").map(check => check.ruleId));
    const measured = category === "performance" && lab !== undefined && Number.isFinite(lab) && tested.size > 0;
    const sufficient = category === "performance" ? measured : sample.size > 0 && assessed.some(check =>
      check.severity !== "notice" && ((category === "technical" && check.scope === "site") || affected(check, sample).eligible.size > 0));
    const coverage = category === "performance"
      ? performanceEligible ? clamp(tested.size / performanceEligible,1) : null
      : siteCoverage == null || !eligible.size ? null : clamp(siteCoverage * tested.size / eligible.size,1);
    const score = sufficient ? (category === "performance" ? clamp(lab!,100) :
      Math.round(clamp(100 - penalties.reduce((sum,item) => sum + item.penalty, 0),100) * 100) / 100) : null;
    const state = !sufficient ? "insufficient" : coverage == null || coverage < 0.9 || unknownRules.length > 0 || tested.size < 3 ||
      !assessed.some(check => check.status !== "needs_review") ? "provisional" : "measured";
    const confidence = !sufficient ? null : state === "measured" ? "high" :
      tested.size < 3 || assessed.every(check => check.status === "needs_review") ? "low" : "medium";
    return {category, score, state, coverage, confidence, eligiblePages:eligible.size, affectedPages,
      impactingIssues:penalties.length, unknownRules, source:unique(assessed.map(check=>check.source)).join(" · ")};
  });
  const core = categories.filter(entry => entry.score !== null && weights[entry.category] > 0);
  const availableWeight = core.reduce((sum,entry) => sum + weights[entry.category],0);
  const score = availableWeight < 50 ? null : Math.round(
    core.reduce((sum,entry) => sum + entry.score! * weights[entry.category],0) / availableWeight * 100
  ) / 100;
  return {categories, overall:{score, availableWeight,
    state: score === null ? "insufficient" : availableWeight < 100 || core.some(entry => entry.state !== "measured") ? "provisional" : "measured"}};
}
