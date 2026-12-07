import { describe, expect, it, vi } from "vitest";
import {readXaiEvidence,requestXaiEvidence} from "./platform-ai-xai.ts";

function completed(urls:string[], str="Answer with 😀 and العربية before citations: ") {
  let text=str;
  const annotations=urls.map((url,index)=>{
    const start_index=Array.from(text).length;
    const title=String(index+1);
    text+="[["+title+"]]("+url+")";
    return {type:"url_citation",url,start_index,end_index:Array.from(text).length,title};
  });
  return {object:"response",status:"completed",usage:{num_server_side_tools_used:1,server_side_tool_usage_details:{web_search_calls:1}},
    citations:["https://retrieve-only.example.com/"],output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text,annotations}]}]};
}
const fields={key:"fixture-key",model:"grok-4.7",query:"Which public SEO audit products exist?",language:"Arabic"};

describe("xAI Grok inline citation exposure",()=>{
  it("validates provider positions as characters, including Unicode; ignores encountered-only citations and discards text",()=>{
    const response=completed(["https://siteradar.site/?tracking=secret#anchor","https://siteradar.site/","https://example.org/wiki/Thing_(product)"]);
    expect(readXaiEvidence(response)).toEqual({state:"citations_observed",links:["https://siteradar.site/","https://example.org/wiki/Thing_(product)"]});
    expect(JSON.stringify(readXaiEvidence(response))).not.toMatch(/fixture-key|retrieve-only|tracking|Answer with/);
  });

  it("returns no links for incomplete, ungrounded, retrieval-only, or missing usage responses",()=>{
    expect(readXaiEvidence({...completed(["https://siteradar.site/"]),status:"incomplete"})).toEqual({state:"answer_unavailable",links:[]});
    expect(readXaiEvidence({...completed(["https://siteradar.site/"]),usage:{num_server_side_tools_used:0}})).toEqual({state:"answer_unavailable",links:[]});
    expect(readXaiEvidence({...completed(["https://siteradar.site/"]),usage:{num_server_side_tools_used:2}})).toEqual({state:"data_incomplete",links:[]});
    expect(readXaiEvidence({...completed(["https://siteradar.site/"]),usage:undefined})).toEqual({state:"data_incomplete",links:[]});
    expect(readXaiEvidence({...completed(["https://siteradar.site/"]),usage:{num_server_side_tools_used:1,server_side_tool_usage_details:{web_search_calls:0}}})).toEqual({state:"data_incomplete",links:[]});
    expect(readXaiEvidence(completed([]))).toEqual({state:"data_incomplete",links:[]});
  });

  it("returns incomplete, never a partial observation, for mismatched position, URL, label or restricted links",()=>{
    const wrongPosition=completed(["https://siteradar.site/"]);
    wrongPosition.output[0].content[0].annotations[0].end_index--;
    expect(readXaiEvidence(wrongPosition)).toEqual({state:"data_incomplete",links:[]});
    const wrongUrl=completed(["https://siteradar.site/"]);
    wrongUrl.output[0].content[0].annotations[0].url="https://other.example.org/";
    expect(readXaiEvidence(wrongUrl)).toEqual({state:"data_incomplete",links:[]});
    const wrongLabel=completed(["https://siteradar.site/"]);
    wrongLabel.output[0].content[0].annotations[0].title="2";
    expect(readXaiEvidence(wrongLabel)).toEqual({state:"data_incomplete",links:[]});
    expect(readXaiEvidence(completed(["https://siteradar.site/","https://127.0.0.1/"]))).toEqual({state:"data_incomplete",links:[]});
    expect(readXaiEvidence(completed(Array.from({length:21},(_,i)=>"https://example.org/"+i)))).toEqual({state:"data_incomplete",links:[]});
  });

  it("sends just one bounded request using web_search and the official max_turns property",async()=>{
    const request=vi.fn<typeof fetch>().mockResolvedValue(Response.json(completed(["https://siteradar.site/"])));
    expect(await requestXaiEvidence({...fields,request})).toEqual({state:"citations_observed",links:["https://siteradar.site/"]});
    expect(request).toHaveBeenCalledOnce();
    const [url,options]=request.mock.calls[0];
    expect(url).toBe("https://api.x.ai/v1/responses");
    expect(options).toMatchObject({method:"POST",redirect:"error",headers:{Authorization:"Bearer fixture-key"}});
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      store:false,max_turns:1,parallel_tool_calls:false,tools:[{type:"web_search"}],input:[{role:"user",content:fields.query}],
    });
    expect(String(options?.body)).not.toContain("fixture-key");
  });

  it("fails closed on oversized/invalid body, provider error, or non-200",async()=>{
    const invoke=(request:typeof fetch)=>requestXaiEvidence({...fields,request});
    expect(await invoke(async()=>new Response("x".repeat(750001)))).toEqual({state:"data_incomplete",links:[]});
    expect(await invoke(async()=>new Response("malformed"))).toEqual({state:"data_incomplete",links:[]});
    expect(await invoke(async()=>Response.json({error:{message:"private details"}}))).toEqual({state:"provider_unavailable",links:[]});
    expect(await invoke(async()=>new Response("",{status:429}))).toEqual({state:"provider_unavailable",links:[]});
    expect(await invoke(async()=>{throw new Error("send failure");})).toEqual({state:"provider_unavailable",links:[]});
  });
});
