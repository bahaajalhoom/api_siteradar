import { describe, expect, it, vi } from "vitest";
import { collectGoogleAiMode, googleAiModePrompts, readGoogleAiMode } from "./google-ai-mode.ts";
import { buildAuditV2Report } from "./audit-v2-report.ts";
import type { Audit, AuditConfig } from "../lib/types.ts";

const input: AuditConfig = {
  url:"https://example.com/private/path?token=never-send", country:"Germany", city:"Berlin", language:"German", device:"Mobile",
  maxPages:50, authorized:true, trackGoogleAiMode:true, keywordSource:"provided", keywords:["Web audit","web   audit","technical audit","third"],
};
const evidence = {
  search_parameters:{engine:"google_ai_mode"}, text_blocks:[{type:"paragraph",snippet:"Actual answer body stays at the provider."}],
  references:[{link:"https://example.com/page?api_key=private#ref"}, {link:"https://docs.example.com/guide"},
    {link:"https://different.com/guide"},
    {link:"https://example.com.lookalike.org/guide"}, {link:"https://www.example.com/page?utm_source=partner"}],
};
const epoch = "2026-12-07T00:00:00.000Z";
const now = () => new Date(epoch);

describe("owner-opted Google AI Mode collection", () => {
  it("sends only two distinct, explicit public queries with locale, never sends page content or project URL", async () => {
    const request = vi.fn(async (url: string|URL|Request, options?:RequestInit) => {
      expect(options?.redirect).toBe("error");
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      const parsed = new URL(String(url));
      expect(parsed.origin + parsed.pathname).toBe("https://serpapi.com/search.json");
      const params = Object.fromEntries(parsed.searchParams.entries());
      expect(params).toMatchObject({engine:"google_ai_mode",gl:"de",hl:"de",location:"Berlin, Germany",device:"mobile",
        api_key:"fixture-personal-secret",no_cache:"true"});
      expect(Object.keys(params).sort()).toEqual(["api_key","device","engine","gl","hl","location","no_cache","q"]);
      expect(String(url)).not.toMatch(/never-send|private%2Fpath/);
      return Response.json(evidence);
    });
    const key = vi.fn(() => "fixture-personal-secret");
    const rows = await collectGoogleAiMode(input,{getPersonalKey:key,request,now});
    expect(request).toHaveBeenCalledTimes(2);
    expect(key).toHaveBeenCalledTimes(1);
    expect(rows.map(row => row.phrase)).toEqual(["Web audit","technical audit"]);
    expect(rows[0]).toEqual({phrase:"Web audit",provider:"SerpApi",engine:"Google AI Mode",checkedAt:epoch,
      language:"German",device:"Mobile",market:"Berlin, Germany",state:"citations_observed",citations:4,siteCitations:2,
      sourceLinks:["https://example.com/page","https://docs.example.com/guide","https://different.com/guide","https://example.com.lookalike.org/guide"]});
    expect(JSON.stringify(rows)).not.toMatch(/fixture-personal-secret|Actual answer body|api_key=private/);
  });

  it("skips unauthorized, not opted-in, auto-derived, empty, and sensitive-only prompts before touching credentials", async () => {
    const getPersonalKey = vi.fn(() => "fixture");
    const request = vi.fn();
    for (const config of [
      {...input, authorized:false}, {...input, trackGoogleAiMode:undefined}, {...input,keywordSource:"extracted" as const},
      {...input, keywords:[]}, {...input, keywords:["qa@example.com","https://example.com/?token=skip", "with\nnewline"]},
    ]) expect(await collectGoogleAiMode(config,{request,getPersonalKey})).toEqual([]);
    expect(getPersonalKey).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("reports no usable data without a personal key and stops before a second request if cancelled", async () => {
    const request = vi.fn(async () => Response.json(evidence));
    const rows = await collectGoogleAiMode(input,{getPersonalKey:() => "",request,now});
    expect(rows.map(row=>row.state)).toEqual(["provider_unavailable","provider_unavailable"]);
    expect(request).not.toHaveBeenCalled();
    let cancelled = false;
    const result = await collectGoogleAiMode(input,{getPersonalKey:() => "fixture-key",request:async () => {
      cancelled=true;
      return Response.json(evidence);
    },canContinue:()=>!cancelled});
    expect(result).toHaveLength(1);
  });

  it("keeps failed, missing, incomplete and complete citation scenarios distinct", () => {
    expect(readGoogleAiMode({error:"integration unavailable"},"example.com").state).toBe("provider_unavailable");
    expect(readGoogleAiMode({ ...evidence,search_parameters:{engine:"google_ai_overview"} },"example.com").state).toBe("provider_unavailable");
    expect(readGoogleAiMode({references:evidence.references},"example.com").state).toBe("feature_not_returned");
    expect(readGoogleAiMode({text_blocks:evidence.text_blocks,references:[]},"example.com").state).toBe("data_incomplete");
    expect(readGoogleAiMode({...evidence,references:[{link:"https://different.com/citation"},{link:"mailto:personal@example.com"}]},"example.com"))
      .toMatchObject({state:"data_incomplete",citations:1,siteCitations:0});
    expect(readGoogleAiMode({...evidence,references:[{link:"https://other.com/reference"}]},"example.com"))
      .toMatchObject({state:"citations_observed",citations:1,siteCitations:0});
  });

  it("does not inflate Google Overview totals with AI Mode and ignores synthetic data", async () => {
    const audit: Audit={id:"audit",name:"Example",url:input.url,status:"completed",createdAt:epoch,config:input,
      score:null,scores:[],events:[],pages:[],findings:[]};
    const rows = await collectGoogleAiMode(input,{getPersonalKey:()=>"fixture",request:async()=>Response.json(evidence),now});
    const report = buildAuditV2Report(audit,[],[],epoch,{aiModeQueries:rows});
    expect(report.visibility.ai.observations).toBe(0);
    expect(report.visibility.citationRates).toBeUndefined();
    expect(report.visibility.aiQueries).toHaveLength(2);
    expect(report.visibility.aiQueries?.[0].engine).toBe("Google AI Mode");
    expect(buildAuditV2Report({...audit,synthetic:true},[],[],epoch,{aiModeQueries:rows}).visibility.aiQueries).toEqual([]);
    expect(googleAiModePrompts({...input, keywords:["  Café","café"," another","third"]})).toEqual(["Café","another"]);
  });
});
