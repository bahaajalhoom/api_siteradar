import { describe, expect, it, vi } from "vitest";
import { readPerplexityEvidence, requestPerplexityEvidence } from "./platform-ai-perplexity.ts";

const model = "perplexity/sonar";
const search = (id: number, url: string, source = "web") => ({ id, url, source });
const answer = (text: string, status = "completed") => ({
  type: "message", role: "assistant", status, content: [{type:"output_text", text}],
});
const data = (text: string, results = [search(1,"https://example.com/docs?secret=omit#heading"),
  search(2,"https://other.com/published"),search(3,"https://retrieved-but-unreferenced.net/")]) => ({
  model, status: "completed", output: [{ type:"search_results", results }, answer(text)],
});
const key = "synthetic-key-not-a-credential";
const opts = { key,model,query:"Compare website audits",language:"English" };

describe("Perplexity Agent API Sonar answer evidence", () => {
  it("matches only cited final-answer markers and reports native-model URLs with no query or fragment", () => {
    const payload = data("Compare the service [1][2]. Another result [1].");
    expect(readPerplexityEvidence(payload)).toEqual({state:"citations_observed",
      links:["https://example.com/docs","https://other.com/published"]});
    expect(readPerplexityEvidence(data("Answer without inline citations. [1](https://example.com)"))).toEqual({
      state:"data_incomplete",links:[],
    });
  });
  it("does not treat ambiguous source IDs, private-style URLs, or partial answers as absence", () => {
    const payload = data("Supported [2], unresolved [1][3][4].",[
      search(1,"https://different.com/a"),search(1,"https://different.com/b"),search(2,"https://public.example.com/good"),
      search(3,"http://localhost/internal"),search(4,"https://private.example.com/path","files"),
    ]);
    expect(readPerplexityEvidence(payload)).toEqual({state:"data_incomplete",links:["https://public.example.com/good"]});
    expect(readPerplexityEvidence(data("Supported [1] and [9]."))).toEqual({state:"data_incomplete",links:["https://example.com/docs"]});
    expect(readPerplexityEvidence({...data("Supported [1]."),status:"incomplete"})).toEqual({state:"answer_unavailable",links:[]});
    expect(readPerplexityEvidence({...data("Supported [1]."),model:"openai/gpt-test"})).toEqual({state:"provider_unavailable",links:[]});
  });
  it("ignores previous messages, code and result blocks unassociated with answer generation", () => {
    const text = "Only this source [2]. Example code `[3]`.";
    const payload = data(text);
    payload.output.splice(1,0,answer("Draft cited [3]."));
    payload.output.push({type:"search_results",results:[search(2,"https://future.net/")]});
    expect(readPerplexityEvidence(payload)).toEqual({state:"citations_observed",links:["https://other.com/published"]});
    expect(readPerplexityEvidence({...payload, output:[...payload.output, answer("unfinished", "in_progress")]}))
      .toEqual({state:"answer_unavailable", links:[]});
  });
  it("calls only the fixed official endpoint with no fallback, bounded cost/options and no remote storage", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(data("Answer supported [2].")));
    expect(await requestPerplexityEvidence({...opts,request})).toEqual({ state:"citations_observed",links:["https://other.com/published"] });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe("https://api.perplexity.ai/v1/agent");
    expect(init).toMatchObject({method:"POST",redirect:"error",signal:expect.any(AbortSignal),
      headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"}});
    expect(JSON.parse(String(init?.body))).toMatchObject({model,input:opts.query,store:false,stream:false,max_tool_calls:1,
      max_output_tokens:800,parallel_tool_calls:false,tools:[{type:"web_search",max_results:12}],tool_choice:"required"});
    expect(JSON.stringify(init?.body)).not.toContain(key);
  });
  it("never calls a substituted model and handles HTTP, redirects, errors and oversized responses defensively", async () => {
    const request = vi.fn<typeof fetch>();
    expect((await requestPerplexityEvidence({...opts,model:"other/vendor",request})).state).toBe("provider_unavailable");
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(new Response("unauthorized",{status:401}))
      .mockResolvedValueOnce(new Response("redirect",{status:302,headers:{Location:"https://other-site.net"}}))
      .mockResolvedValueOnce(new Response("x".repeat(750_001)))
      .mockRejectedValueOnce(new Error(key));
    for(let i=0;i<4;i++) expect(await requestPerplexityEvidence({...opts,request})).toEqual({state:"provider_unavailable",links:[]});
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls.every(([url])=>url==="https://api.perplexity.ai/v1/agent")).toBe(true);
  });
});
