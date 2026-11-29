import type { Audit } from "../lib/types.ts";

const url = "https://example.test/";
export const exampleAudit: Audit = {
  id: "audit-fixture",
  name: "Fixture",
  url,
  config: { url, country: "United States", language: "English", device: "Mobile", maxPages: 1, keywords: [], authorized: true },
  status: "completed",
  synthetic: true,
  createdAt: "2026-11-29T00:00:00Z",
  pages: [{ url, status: 200, title: "Fixture", description: "", h1: [], canonical: url, words: 1, issues: 1, indexable: false, schema: [] }],
  findings: [
    { id: "f1", rule: "SEO-INDEX-001", title: "Noindex", category: "SEO", severity: "High", pages: [url], evidence: "Noindex", recommendation: "Review.", effort: "15 min", kind: "Observed" },
    { id: "f2", rule: "PERF-IMG-001", title: "Image", category: "Performance", severity: "Low", pages: [url], evidence: "Image", recommendation: "Review.", effort: "15 min", kind: "Observed" },
  ],
  score: null,
  scores: [],
  events: [],
};
