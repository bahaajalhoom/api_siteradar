import type { DatabaseSync } from "node:sqlite";
import type { Audit, AuditResource } from "../lib/types.ts";
import { auditV2RuleVersion, type AuditV2Check, type AuditV2VisibilityQuery } from "../lib/audit-v2.ts";
import { auditV2FieldData } from "./audit-v2-field.ts";
import { auditV2Content } from "./audit-v2-content.ts";
import { auditV2Discovery } from "./audit-v2-discovery.ts";
import { auditV2Technical } from "./audit-v2-technical.ts";
import { auditV2Semantic } from "./audit-v2-semantic.ts";
import { buildAuditV2Report, createAuditV2Capture } from "./audit-v2-report.ts";

function previousAudit(db: DatabaseSync, audit: Audit) {
  if (!audit.ownerId || !audit.projectId) return undefined;
  const previous = db.prepare(`
    SELECT id FROM audits
    WHERE owner_id=? AND status='completed' AND id<>? AND created_at<=?
      AND json_extract(body,'$.projectId')=?
      AND json_extract(body,'$.config.url')=?
      AND json_extract(body,'$.config.language')=?
      AND json_extract(body,'$.config.device')=?
      AND json_extract(body,'$.config.country')=?
      AND coalesce(json_extract(body,'$.config.city'),'')=?
      AND coalesce(json_extract(body,'$.config.includeUrls'),'[]')=?
      AND coalesce(json_extract(body,'$.config.maxPages'),0)=?
      AND coalesce(json_extract(body,'$.config.maxDepth'),-1)=?
      AND coalesce(json_extract(body,'$.config.performancePages'),1)=?
    ORDER BY created_at DESC,id DESC LIMIT 1
  `).get(audit.ownerId,audit.id,audit.createdAt,audit.projectId,audit.config.url,
    audit.config.language,audit.config.device,audit.config.country,audit.config.city ?? "",
    JSON.stringify(audit.config.includeUrls ?? []),audit.config.maxPages,audit.config.maxDepth ?? -1,audit.config.performancePages ?? 1);
  return typeof previous?.id==="string" ? previous.id : undefined;
}

const crawlRules = {
  "CRAWL-ORPHAN-001": ["CRAWL-ORPHAN-CANDIDATE","sitemap-no-inbound"],
  "CRAWL-PAGINATION-TARGET": ["CRAWL-PAGINATION-TARGET","pagination"],
  "CRAWL-PAGINATION-MISSING": ["CRAWL-PAGINATION-MISSING","pagination-target-missing"],
} as const;

function existingCrawlChecks(audit: Audit): AuditV2Check[] {
  const eligibleUrls = audit.pages.filter(page=>page.indexable).map(page=>page.url);
  return audit.findings.flatMap(finding=>{
    const rule = crawlRules[finding.rule as keyof typeof crawlRules];
    if(!rule) return [];
    const [ruleId,rootCauseGroup] = rule;
    return [{ruleId,rootCauseGroup,category:"technical",title:finding.title,description:finding.title,
      severity:"low",status:"needs_review",scope:"url",affectedUrls:finding.pages,eligibleUrls,
      evidence:[{url:finding.pages[0],excerpt:finding.evidence}],impact:"indexing",confidence:0.5,
      recommendation:finding.recommendation,estimatedEffort:"medium",dedupeKey:ruleId,ruleVersion:auditV2RuleVersion,
      source:"Observed crawl and link graph"}];
  });
}

export async function finalizeAuditV2(audit:Audit, capture:ReturnType<typeof createAuditV2Capture>, db:DatabaseSync, options:{
  resources?:AuditResource[]; sitemap?:ReadonlySet<string>; pageLimit?:number; crawlSeconds?:number; aiModeQueries?:AuditV2VisibilityQuery[];
} = {}) {
  if (!capture.mode) return undefined;
  const origin = new URL(audit.url).origin;
  const [editorial,fieldPerformance] = await Promise.all([
    auditV2Semantic(capture.pages,audit.config.keywords),
    capture.pages.some(page=>page.status>=200&&page.status<300&&page.html) ? auditV2FieldData(origin,audit.config.device) : undefined,
  ]);
  const aeoCoverage = {questionPages:0,candidates:0,missingNearby:0,vagueCandidates:0,rated:0,good:0,moderate:0,weak:0};
  for (const assessment of editorial.assessments ?? []) {
    if (!assessment.aeo) continue;
    aeoCoverage.rated++;
    if (assessment.aeo.score >= 80) aeoCoverage.good++;
    else if (assessment.aeo.score >= 50) aeoCoverage.moderate++;
    else aeoCoverage.weak++;
  }
  const checks = [
    ...auditV2Technical(capture.pages),
    ...auditV2Content(capture.pages, totals=>{
      if (totals.candidates) aeoCoverage.questionPages++;
      aeoCoverage.candidates += totals.candidates;
      aeoCoverage.missingNearby += totals.missingNearby;
      aeoCoverage.vagueCandidates += totals.vagueCandidates;
    }),
    ...auditV2Discovery(origin,options.resources ?? audit.resources ?? [],audit.pages,options.sitemap),
    ...existingCrawlChecks(audit),
    ...editorial.checks,
  ];
  if (audit.crawlCoverage?.skipped?.some(entry=>["page_limit","time_limit","depth"].includes(entry.reason))) checks.push({
    ruleId:"CRAWL-COVERAGE-LOW",category:"technical",title:"The crawl stopped with known URLs outside the sample",
    description:"At least one discovered URL was left outside configured scan limits.",severity:"notice",status:"observed",scope:"site",
    affectedUrls:[],eligibleUrls:[],evidence:audit.crawlCoverage.skipped.filter(entry=>["page_limit","time_limit","depth"].includes(entry.reason))
      .map(entry=>({observedValue:`${entry.count} excluded: ${entry.reason}`})),impact:"unknown",confidence:1,
    recommendation:"Review skipped reasons and increase the relevant budget only when needed.",estimatedEffort:"small",
    dedupeKey:"CRAWL-COVERAGE-LOW",ruleVersion:auditV2RuleVersion,source:"Crawl ledger",
  });
  return buildAuditV2Report(audit,capture.pages,checks,audit.completedAt ?? new Date().toISOString(),{
    mode:capture.mode,aiModeQueries:options.aiModeQueries,captureExcluded:capture.excluded,effectivePageLimit:options.pageLimit,crawlSeconds:options.crawlSeconds,
    previousAuditId:previousAudit(db,audit),semantic:editorial.semantic,assessments:editorial.assessments,aeoCoverage,fieldPerformance,
  });
}
