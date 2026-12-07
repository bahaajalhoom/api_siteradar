import type { AuditV2Report } from "./audit-v2.ts";

export const googleAiOverviewEngine = "Google AI Overview";

export const googleAiModeEngine = "Google AI Mode";
export const platformAiEngine = "OpenAI API web search";
export const platformClaudeEngine = "Claude API web search";
export const platformPerplexityEngine = "Perplexity Sonar API web search";
export const platformXaiEngine = "Grok API web search";
export const platformAnswerEngines = [platformAiEngine, platformClaudeEngine, platformPerplexityEngine, platformXaiEngine] as const;

export function auditOverviewVisibility(visibility: AuditV2Report["visibility"] | undefined,
  engine: typeof googleAiOverviewEngine | typeof googleAiModeEngine | (typeof platformAnswerEngines)[number] = googleAiOverviewEngine) {
  const queries = (visibility?.aiQueries ?? []).filter(row => row.engine === engine);
  const measured = queries.filter(row => row.state === "citations_observed" && row.citations > 0);
  const cited = measured.filter(row => row.siteCitations > 0).length;
  return {
    engine,
    source: "audit_search_provider" as const,
    citations: {
      state: (cited ? "cited_in_sample" : measured.length ? "not_cited_in_sample"
        : queries.length ? "no_usable_data" : "not_measured") as
        "cited_in_sample" | "not_cited_in_sample" | "no_usable_data" | "not_measured",
      matched: cited, measured: measured.length, without_usable_data: queries.length - measured.length,
    },
    brand_mentions: { state: "not_measured" as const },
    ...(engine !== googleAiOverviewEngine && queries.length ? { samples: queries.slice(0, 2).map(row => ({
      query: row.phrase, state: row.state, checked_at: row.checkedAt, requested_market: row.market,
      language: row.language, device: row.device, model: row.model, query_kind: row.queryKind, citations: row.citations, site_citations: row.siteCitations,
      ...(row.sourceLinks?.length ? { source_links: row.sourceLinks.slice(0, 20) } : {}),
    })) } : {}),
  };
}
