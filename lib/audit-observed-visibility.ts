import type { AuditV2Report } from "./audit-v2.ts";

export const googleAiOverviewEngine = "Google AI Overview";

export function auditOverviewVisibility(visibility: AuditV2Report["visibility"] | undefined) {
  const queries = (visibility?.aiQueries ?? []).filter(row => row.engine === googleAiOverviewEngine);
  const measured = queries.filter(row => row.state === "citations_observed" && row.citations > 0);
  const cited = measured.filter(row => row.siteCitations > 0).length;
  return {
    engine: googleAiOverviewEngine,
    source: "audit_search_provider" as const,
    citations: {
      state: (cited ? "cited_in_sample" : measured.length ? "not_cited_in_sample"
        : queries.length ? "no_usable_data" : "not_measured") as
        "cited_in_sample" | "not_cited_in_sample" | "no_usable_data" | "not_measured",
      matched: cited, measured: measured.length, without_usable_data: queries.length - measured.length,
    },
    brand_mentions: { state: "not_measured" as const },
  };
}
