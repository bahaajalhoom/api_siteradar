import type { Audit, PerformanceReport } from "./types.ts";

export type PageKind = "home" | "product" | "article" | "category" | "other";

export function performancePageKind(url: string): PageKind {
  const segments = new URL(url).pathname.toLowerCase().split("/").filter(Boolean);
  if (!segments.length) return "home";
  if (segments.some(segment => /^(categories|category|collections|collection|product-category|taxonomy|tag|tags)$/.test(segment))) return "category";
  if (segments.length > 1 && segments.some(segment => /^(products?|item|items|p)$/.test(segment))) return "product";
  if (segments.length > 1 && segments.some(segment => /^(blogs?|articles?|news|posts?)$/.test(segment))) return "article";
  return "other";
}

function summary(values: number[]) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return {
    mean: Math.round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
  };
}

export function summarizePerformance(audit: Pick<Audit, "performance" | "performanceCoverage">) {
  const coverage = audit.performanceCoverage;
  const measured = coverage
    ? coverage.measurements.flatMap(entry => entry.report ? [{ url: entry.url, report: entry.report }] : [])
    : audit.performance ? [{ url: audit.performance.url, report: audit.performance }] : [];
  const urlReports = new Map<string, { url: string; report: PerformanceReport }>();
  for (const entry of measured) urlReports.set(entry.report.url, entry);
  const rows = [...urlReports.values()];
  const groups: PageKind[] = ["home", "product", "article", "category", "other"];
  return {
    measured: rows.length,
    eligible: coverage?.eligible ?? (audit.performance ? 1 : undefined),
    attempted: coverage?.measurements.length ?? rows.length,
    performance: summary(rows.map(row => row.report.score)),
    accessibility: summary(rows.map(row => row.report.accessibility)),
    worst: [...rows].sort((a, b) => a.report.score - b.report.score || a.url.localeCompare(b.url)).slice(0, 10),
    groups: groups.flatMap(kind => {
      const matches = rows.filter(row => performancePageKind(row.report.url) === kind);
      return matches.length ? [{ kind, count: matches.length, score: summary(matches.map(row => row.report.score)) }] : [];
    }),
  };
}
