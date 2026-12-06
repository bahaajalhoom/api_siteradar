import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { Audit } from "../lib/types.ts";
import { createAuditV2Capture } from "./audit-v2-report.ts";
import { finalizeAuditV2 } from "./audit-v2-run.ts";

const url="https://example.test/";
const config={url,country:"United States",language:"English",device:"Desktop",maxPages:3,keywords:[],authorized:true};
const audit:Audit={id:"new",ownerId:"owner",projectId:"project",name:"Example",url,config,status:"completed",
  createdAt:"2026-12-06T12:00:00Z",completedAt:"2026-12-06T12:03:00Z",
  pages:[{url,status:200,title:"",description:"",h1:["Example"],canonical:url,words:12,issues:1,indexable:true,schema:[]}],
  findings:[],scores:[],score:98,events:[]};

it("links only a comparable previous run and preserves old and new baseline data", async()=>{
  vi.stubEnv("AUDIT_V2_SEMANTIC","0");
  vi.stubEnv("AUDIT_V2_CRUX_API_KEY","");
  const database=new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE audits (id TEXT, owner_id TEXT, status TEXT, created_at TEXT, body TEXT)");
    const insert=database.prepare("INSERT INTO audits VALUES (?,?,?,?,?)");
    for(const [id,ownerId,createdAt,device] of [
      ["matched","owner","2026-12-05","Desktop"],["other-device","owner","2026-12-06","Mobile"],
      ["other-owner","other","2026-12-06","Desktop"],
    ]) insert.run(id,ownerId,"completed",createdAt,JSON.stringify({...audit,id,ownerId,createdAt,config:{...config,device}}));

    const capture=createAuditV2Capture("shadow");
    capture.record({url,status:200,html:"<html lang=en><main><h1>Example</h1><h2>How can I use it?</h2><p>Yes.</p></main></html>"});
    const source=structuredClone(audit);
    const report=await finalizeAuditV2(audit,capture,database,{pageLimit:3,crawlSeconds:30});
    expect(audit).toEqual(source);
    expect(report).toMatchObject({mode:"shadow",previousAuditId:"matched",baseline:{score:98},aeoCoverage:{candidates:1,vagueCandidates:1,rated:0}});
    expect(report?.checks).toContainEqual(expect.objectContaining({ruleId:"SEO-TITLE-MISSING",status:"observed"}));
    expect(JSON.parse(String(database.prepare("SELECT body FROM audits WHERE id='matched'").get()?.body))).not.toHaveProperty("auditV2");
  } finally{
    database.close();
    vi.unstubAllEnvs();
  }
});
