import { describe, expect, it, vi } from "vitest";
import { readClaudeEvidence, requestClaudeEvidence } from "./platform-ai-claude.ts";

const citation = (url:unknown) => ({type:"web_search_result_location",url,title:"A source",cited_text:"Never save this excerpt"});
const tool = {type:"server_tool_use",id:"srvtoolu_fixture",name:"web_search",input:{query:"private probe body"}};
const result = {type:"web_search_tool_result",tool_use_id:tool.id,content:[
  {type:"web_search_result",url:"https://ignored.example.net/retrieved",title:"Retrieved only",encrypted_content:"discard"},
]};
const completed = (content:unknown[]) => ({id:"msg_fixture",type:"message",role:"assistant",stop_reason:"end_turn",content});
const response = (urls:unknown[]) => completed([tool,result,{type:"text",text:"Unretained response text",citations:urls.map(citation)}]);
const requestInput = {key:"fixture-key",model:"claude-example-v1",query:"Which website audit tools are available?",language:"English"};

describe("Claude official web-search exposure", () => {
  it("keeps only explicit answer citations, deduplicated for public citation evidence", () => {
    const evidence = readClaudeEvidence(response(["https://siteradar.site/?tracking=secret#heading","https://siteradar.site/","https://official.example.com/source"]));
    expect(evidence).toEqual({state:"citations_observed",links:["https://siteradar.site/","https://official.example.com/source"]});
    expect(JSON.stringify(evidence)).not.toMatch(/excerpt|response text|ignored\.example|tracking/);
  });

  it("rejects incomplete answers and fails closed if any observed citation cannot be kept", () => {
    expect(readClaudeEvidence({...response(["https://siteradar.site/"]),stop_reason:"max_tokens"}))
      .toEqual({state:"answer_unavailable",links:[]});
    expect(readClaudeEvidence(completed([{type:"text",text:"An ungrounded answer",citations:[citation("https://siteradar.site/")]}])))
      .toEqual({state:"answer_unavailable",links:[]});
    expect(readClaudeEvidence(response(["https://siteradar.site/", "https://user:secret@private.example.com/"])))
      .toEqual({state:"data_incomplete",links:[]});
    expect(readClaudeEvidence(response(["https://127.0.0.1/"]))).toEqual({state:"data_incomplete",links:[]});
    expect(readClaudeEvidence(response([]))).toEqual({state:"data_incomplete",links:[]});
    expect(readClaudeEvidence(response(Array.from({length:21},(_,i)=>"https://example.com/a"+i))))
      .toEqual({state:"data_incomplete",links:[]});
  });

  it("checks that the web search result belongs to exactly one matching search, and recognizes tool errors in HTTP 200", () => {
    const answer = {type:"text",text:"Answer",citations:[citation("https://siteradar.site/")]};
    expect(readClaudeEvidence(completed([tool,{...result,tool_use_id:"another"},answer])).state).toBe("data_incomplete");
    expect(readClaudeEvidence(completed([tool,tool,result,answer])).state).toBe("data_incomplete");
    expect(readClaudeEvidence(completed([tool,{...result,content:{type:"web_search_tool_result_error",error_code:"too_many_requests"}},answer])))
      .toEqual({state:"provider_unavailable",links:[]});
    expect(readClaudeEvidence(completed([{...answer,text:"model preamble"},tool,result])).state).toBe("answer_unavailable");
  });

  it("uses the fixed Messages endpoint, one official search, no redirect and no account content", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(response(["https://siteradar.site/path"])));
    expect(await requestClaudeEvidence({...requestInput,request})).toEqual({state:"citations_observed",links:["https://siteradar.site/path"]});
    expect(request).toHaveBeenCalledOnce();
    const [url,opts] = request.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(opts).toMatchObject({method:"POST",redirect:"error",headers:{"x-api-key":"fixture-key","anthropic-version":"2023-06-01"}});
    expect(opts?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(opts?.body))).toMatchObject({
      model:requestInput.model,messages:[{role:"user",content:requestInput.query}],
      tools:[{name:"web_search",type:"web_search_20250305",max_uses:1}],
    });
    expect(String(opts?.body)).not.toContain("fixture-key");
  });

  it("reports oversized or invalid body as incomplete and HTTP and transport failures as unavailable", async () => {
    const invoke = async (request:typeof fetch) => requestClaudeEvidence({...requestInput,request});
    expect(await invoke(async()=>new Response("x".repeat(750_001)))).toEqual({state:"data_incomplete",links:[]});
    expect(await invoke(async()=>new Response('invalid json'))).toEqual({state:"data_incomplete",links:[]});
    expect(await invoke(async()=>new Response('',{status:429}))).toEqual({state:"provider_unavailable",links:[]});
    expect(await invoke(async()=>{throw new Error("transport error with credential");})).toEqual({state:"provider_unavailable",links:[]});
  });
});
