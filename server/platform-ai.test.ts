import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { collectPlatformAi, readPlatformAi } from "./platform-ai.ts";
import type { AuditConfig } from "../lib/types.ts";
const config:AuditConfig={url:"https://example.com/private?session=secret", authorized:true, trackPlatformAi:true,
  country:"United States", language:"English",device:"Desktop",maxPages:10,keywordSource:"provided",keywords:["website audit tools"]};
const now=()=>new Date("2026-12-07T09:00:00Z");
const env={SITERADAR_PLATFORM_AI_ENABLED:"true",SITERADAR_PLATFORM_OPENAI_KEY:"mock-project-secret",
  SITERADAR_PLATFORM_OPENAI_MODEL:"gpt-5-mini",SITERADAR_PLATFORM_AI_DAILY_CAP:"2"};
const payload={status:"completed",output:[{type:"web_search_call",status:"completed"},{type:"message",role:"assistant",status:"completed",
  content:[{type:"output_text",text:"One result",annotations:[{type:"url_citation",url:"https://docs.example.com/page?tracking=1"},
    {type:"url_citation",url:"https://publisher.org/"},{type:"file_citation",url:"https://example.com/fake"}]}]}]};
it("requires completed search and only uses cited public links, not search results or failed responses",()=>{
  expect(readPlatformAi(payload,"example.com")).toEqual({state:"citations_observed",citations:2,siteCitations:1,
    sourceLinks:["https://docs.example.com/page","https://publisher.org/"]});
  expect(readPlatformAi({...payload,status:"incomplete"},"example.com").state).toBe("answer_unavailable");
  expect(readPlatformAi({...payload,output:payload.output.slice(1)},"example.com").state).toBe("answer_unavailable");
  expect(readPlatformAi(payload,"example.net").siteCitations).toBe(0);
});
it("does not use a provider without opt-in, explicit phrases and an operator key",async()=>{
  const db=new DatabaseSync(":memory:");
  const request=vi.fn<typeof fetch>();
  try {
    expect(await collectPlatformAi(config,"owner","audit",{db,now,request,env:{}})).toBeUndefined();
    expect(await collectPlatformAi({...config,trackPlatformAi:false},"owner","audit",{db,now,request,env})).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  } finally {db.close();}
});
it("caps charged attempts per owner, audit and day, and sends no underlying target data",async()=>{
  const db=new DatabaseSync(":memory:");
  const request=vi.fn<typeof fetch>(async (url,init)=>{
    expect(url).toBe("https://api.openai.com/v1/responses");
    const req=JSON.parse(String(init?.body));
    expect(req).toMatchObject({input:"website audit tools",max_tool_calls:1,store:false,tool_choice:"required"});
    expect(String(init?.body)).not.toContain("session=secret");
    return Response.json(payload);
  });
  try {
    const args={db,now,request,env};
    const read=await collectPlatformAi(config,"one","a",args);
    expect(read).toMatchObject({engine:"OpenAI API web search",siteCitations:1});
    expect(JSON.stringify(read)).not.toContain(env.SITERADAR_PLATFORM_OPENAI_KEY);
    expect((await collectPlatformAi(config,"one","b",args))?.state).toBe("budget_not_available");
    expect((await collectPlatformAi(config,"two","a",args))?.state).toBe("budget_not_available");
    expect((await collectPlatformAi(config,"two","b",args))?.state).toBe("citations_observed");
    expect((await collectPlatformAi(config,"three","c",args))?.state).toBe("budget_not_available");
    expect(request).toHaveBeenCalledTimes(2);
  } finally { db.close(); }
});

it("supports URL-only scans and never treats a domain-named query as discovery",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const request:typeof fetch=async(_url,init)=>{
      const input=JSON.parse(String(init?.body)).input;
      expect(input).toBe("What is example.com and what does it offer?");
      return Response.json(payload);
    };
    expect(await collectPlatformAi({...config,keywords:["private extracted title"],keywordSource:"extracted"},
      "owner","id",{db,now,request,env})).toMatchObject({queryKind:"named_domain"});
  } finally {db.close();}
});

it("keeps providers independent and shares the global attempt cap",async()=>{
  const db=new DatabaseSync(":memory:");
  const all={...env,SITERADAR_PLATFORM_CLAUDE_KEY:"fake-claude",SITERADAR_PLATFORM_CLAUDE_MODEL:"claude-sonnet",
    SITERADAR_PLATFORM_GEMINI_KEY:"must-not-use",SITERADAR_PLATFORM_GEMINI_MODEL:"must-not-use"};
  const calls:string[]=[];
  const request:typeof fetch=async url=>{
    calls.push(String(url));
    if(String(url).includes("api.openai.com")) return Response.json(payload);
    if(String(url).includes("api.anthropic.com")) return new Response("",{status:429});
    throw new Error("Unexpected engine");
  };
  try {
    const opts={db,env:all,now,request};
    const {collectPlatformAiSamples}=await import("./platform-ai.ts");
    const rows=await collectPlatformAiSamples(config,"a","audit-a",opts);
    expect(rows).toMatchObject([{engine:"OpenAI API web search",state:"citations_observed"},{engine:"Claude API web search",state:"provider_unavailable"}]);
    expect(calls).toHaveLength(2);
    const capped=await collectPlatformAiSamples(config,"b","audit-b",opts);
    expect(capped.map(row=>row.state)).toEqual(["budget_not_available","budget_not_available"]);
    expect(calls).toHaveLength(2);
  } finally {db.close();}
});
