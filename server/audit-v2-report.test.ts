import { expect, it, vi } from "vitest";
import { auditV2Mode, buildAuditV2Report, createAuditV2Capture } from "./audit-v2-report.ts";
import { scoreAuditV2 } from "../lib/audit-v2.ts";
import type { Audit } from "../lib/types.ts";

const url = "https://example.test/";
const audit: Audit = {id:"audit",name:"Example",url,status:"completed",createdAt:"2026-12-06T00:00:00Z",
  config:{url,country:"United States",language:"English",device:"Desktop",maxPages:20,keywords:[],authorized:true},
  pages:[],findings:[],score:100,scores:[{category:"SEO",value:100,note:"v1"}],events:[]};
it("persists a versioned baseline, omits failed measurements, and leaves v1 untouched", () => {
  const input=structuredClone(audit);
  input.crawlCoverage={attempted:2,rendered:0,renderFailures:2,end:"page_limit",discovered:25,checked:0,
    skipped:[{reason:"page_limit",count:23,examples:["https://example.test/unseen"]}]};
  input.performanceCoverage={eligible:2,requested:2,selected:2,measurements:[{url,error:"Chrome unavailable"}]};
  input.rankings=[{phrase:"query",position:null,url:null,searched:0,results:[],error:"provider unavailable",checkedAt:input.createdAt}];
  const before=structuredClone(input);
  const report=buildAuditV2Report(input,[],[],input.createdAt);
  expect(input).toEqual(before);
  expect(report).toMatchObject({auditVersion:"2",baseline:{score:100,scores:[{category:"SEO",value:100}]},
    overall:{score:null,state:"insufficient"},crawl:{discovered:25,coverage:null,end:"page_limit"},
    visibility:{organic:{observations:0,latestAt:null},ai:{observations:0,latestAt:null}}});
  expect(report.categories.find(row=>row.category==="performance")?.score).toBeNull();
});
it("records real Lighthouse and citation evidence as distinct saved inputs", () => {
  const input=structuredClone(audit);
  input.pages=[{url,status:200,indexable:true,title:"Example",description:"",h1:[],canonical:url,words:10,issues:0,schema:[]}];
  input.performance={url,source:"Lighthouse",device:"Desktop",score:90,seo:99,accessibility:99,bestPractices:99,lcp:1000,cls:0,tbt:0,
    fcp:800,speedIndex:1100,measuredAt:input.createdAt,warnings:[]};
  input.config.keywords=["query"];
  input.rankings=[{provider:"serpapi",phrase:"query",position:1,url,searched:1,results:[{url,position:1,title:"Example",domain:"example.test"}],
    checkedAt:input.createdAt,answers:{answerBox:{state:"not_returned"},aiOverview:{state:"observed",links:[url]}}}];
  const report=buildAuditV2Report(input,[],[],input.createdAt);
  expect(report.performance).toMatchObject({device:"Desktop",kind:"lab",measured:1,min:90,max:90});
  expect(report.visibility).toMatchObject({organic:{observations:1},ai:{observations:1}});
  expect(report.overall.availableWeight).toBe(15);
  expect(report.visibility.citationRates).toMatchObject({tested:1,citedDomain:1,citedAuditedPage:1,citations:1,siteCitations:1});
  const saved = JSON.parse(JSON.stringify(report)) as typeof report;
  expect(scoreAuditV2({checks:saved.checks,...saved.scoringInputs!})).toEqual({categories:saved.categories,overall:saved.overall});
});
it("bounds collected HTML explicitly instead of classifying truncated markup as a pass", () => {
  const capture=createAuditV2Capture("visible");
  capture.record({url,status:200,html:"h".repeat(600_000)});
  expect(capture.pages).toEqual([]);
  expect(capture.excluded).toBe(1);
});

it("defaults new backend scans to visible and preserves explicit rollout controls", () => {
  try {
    vi.stubEnv("AUDIT_V2_MODE", undefined);
    expect(auditV2Mode()).toBe("visible");
    vi.stubEnv("AUDIT_V2_MODE", "shadow");
    expect(auditV2Mode()).toBe("shadow");
    vi.stubEnv("AUDIT_V2_MODE", "off");
    expect(auditV2Mode()).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});
