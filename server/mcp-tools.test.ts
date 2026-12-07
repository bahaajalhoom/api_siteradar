import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMcpTools } from "./mcp-tools.ts";
import type { AuditV2Report } from "../lib/audit-v2.ts";
import type { Audit, Project } from "../lib/types.ts";

const issuer="https://mcp.siteradar.site";
const scopes=["projects:read","projects:write","audits:read","audits:run"];
const config: Audit["config"]={url:"https://example.com/",country:"United States",language:"English",device:"Desktop",maxPages:25,keywords:[],authorized:true};
const opted = {...config, keywords:["audit tools"], keywordSource:"provided" as const, trackGoogleAiMode:true};
const project: Project={id:"a-project",name:"Example",origin:"https://example.com",config,createdAt:"2026-12-06T00:00:00Z"};
const audit: Audit={id:"a-scan",ownerId:"owner1",projectId:project.id,name:"Example",url:"https://example.com/?private=value",status:"queued",
  createdAt:"2026-12-06T00:00:00Z",score:null,scores:[],pages:[],findings:[],events:[],config};
const query = { engine: "Google AI Overview", provider: "SerpApi", phrase: "audit tools", checkedAt: audit.createdAt, language:"English", device:"Desktop", market:"US", state:"citations_observed", citations:3, siteCitations:1 };
const audited: Audit={...audit,id:"completed-scan",status:"completed",auditV2:{
  mode:"visible",overall:{score:90},checks:[],categories:[],
  visibility:{aiQueries:[query,{...query,state:"data_incomplete",citations:0,siteCitations:0},
    {...query,engine:"Google AI Mode",citations:4,siteCitations:0,sourceLinks:["https://example.net/guide"]}]},
} as unknown as AuditV2Report};
const enqueue=vi.fn((_owner:string,_config:Audit["config"])=>({status:201,data:audit}));
const saveProject=vi.fn((_owner:string,_config:Audit["config"])=>"a-project");
const handle=createMcpTools({
  authenticate:req=>req.headers.authorization==="Bearer token" ? {ownerId:"owner1",scopes}
    : req.headers.authorization==="Bearer read" ? {ownerId:"owner1",scopes:["projects:read","audits:read"]} : null,
  challenge:()=>`Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"`,
  issuer,listProjects:owner=>owner==="owner1"?[project]:[],findProject:(owner,origin)=>owner==="owner1" && origin===project.origin?project:null,
  saveProject,getProject:(id,owner)=>owner==="owner1" ? id===project.id ? project : id==="opted-project" ? {...project,id,config:opted} : null : null,
  getAudit:id=>id===audited.id?audited:id===audit.id?audit:id==="other-audit"?{...audit,id,ownerId:"owner2"}:null,
  listAudits:(owner,projectId)=>owner==="owner1"&&projectId===project.id?[audit]:[],enqueue,
});
const server=createServer((req,res)=>void handle(req,res));
let url:string;
beforeAll(async()=>{
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address();
  if (!address || typeof address==="string") throw new Error("No test listener");
  url=`http://127.0.0.1:${address.port}/mcp`;
});
afterAll(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});
const post=(method:string,params:unknown={},auth="token",origin?:string)=>fetch(url,{
  method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+auth,...(origin?{Origin:origin}:{})},
  body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),
});
const call=async(name:string,args:unknown={},auth="token")=>(await (await post("tools/call",{name,arguments:args},auth)).json()).result;
const payload=(value:{content:{text:string}[]})=>JSON.parse(value.content[0].text);

describe("remote MCP transport",()=>{
  it("requires a separate MCP grant and rejects unrelated browser origins",async()=>{
    const denied=await post("initialize",{},"browser-session");
    expect(denied.status).toBe(401);
    expect((await post("initialize",{},"browser-session","https://chatgpt.com")).status).toBe(401);
    expect(denied.headers.get("WWW-Authenticate")).toMatch(/oauth-protected-resource/);
    expect((await post("initialize",{},"token","https://another.example")).status).toBe(403);
  });

  it("negotiates MCP and shows only tools scoped to the current grant",async()=>{
    const init=await (await post("initialize",{protocolVersion:"2025-06-18"})).json();
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.serverInfo.icons).toBeUndefined();
    const modern = await (await post("initialize",{protocolVersion:"2025-11-25"})).json();
    expect(modern.result.serverInfo).toMatchObject({name:"SiteRadar",title:"SiteRadar",
      icons:[{src:expect.stringMatching(/\/favicon\.svg$/),mimeType:"image/svg+xml",sizes:["any"]}]});
    const list=await (await post("tools/list",{},"read")).json();
    expect(list.result.tools[0]._meta.securitySchemes).toEqual([{type:"oauth2",scopes:["projects:read"]}]);
    expect(list.result.tools.map((item:{name:string})=>item.name)).toEqual(["list_projects","list_audits","get_audit"]);
    expect((await call("create_project",{url:"https://example.com"},"read")).isError).toBe(true);
    expect(saveProject).not.toHaveBeenCalled();
  });

  it("reuses an existing project without mutating or scanning it and rejects private targets",async()=>{
    expect(payload(await call("create_project",{url:"https://example.com/demo?token=no"})).created).toBe(false);
    expect((await call("create_project",{url:"https://127.0.0.1"})).isError).toBe(true);
    expect(saveProject).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("returns provider observations without treating missing or different engines as negative",async()=>{
    const measured=payload(await call("get_audit",{audit_id:audited.id},"read")).ai_visibility.engines;
    expect(measured).toEqual([{
      engine:"Google AI Overview",source:"audit_search_provider",
      citations:{state:"cited_in_sample",matched:1,measured:1,without_usable_data:1},
      brand_mentions:{state:"not_measured"},
    },{
      engine:"Google AI Mode",source:"audit_search_provider",
      citations:{state:"not_cited_in_sample",matched:0,measured:1,without_usable_data:0},
      brand_mentions:{state:"not_measured"},
      samples:[{query:"audit tools",state:"citations_observed",checked_at:audit.createdAt,requested_market:"US",
        language:"English",device:"Desktop",citations:4,site_citations:0,source_links:["https://example.net/guide"]}],
    }]);
    expect(payload(await call("get_audit",{audit_id:audit.id})).ai_visibility.engines.map((row:{citations:{state:string}})=>row.citations.state)).toEqual(["not_measured","not_measured"]);
  });

  it("requires an extra user confirmation for a saved Google AI Mode opt-in",async()=>{
    enqueue.mockClear();
    expect((await call("start_audit",{project_id:"opted-project",authorized:true})).isError).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    const started = await call("start_audit",{project_id:"opted-project",authorized:true,ai_mode_credits_confirmed:true});
    expect(started.isError).not.toBe(true);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith("owner1",opted);
    enqueue.mockClear();
  });
  it("requires explicit scan authorization and isolates audit output by owner",async()=>{
    expect((await call("start_audit",{project_id:project.id,authorized:false})).isError).toBe(true);
    expect((await call("start_audit",{project_id:"other-project",authorized:true})).isError).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    const started=payload(await call("start_audit",{project_id:project.id,authorized:true}));
    expect(enqueue).toHaveBeenCalledExactlyOnceWith("owner1",config);
    expect(started.audit.status).toBe("queued");
    expect(started.audit.url).toBe("https://example.com/");
    expect((await call("get_audit",{audit_id:"other-audit"})).isError).toBe(true);
    expect(payload(await call("get_audit",{audit_id:audit.id})).audit.id).toBe(audit.id);
  });
});
