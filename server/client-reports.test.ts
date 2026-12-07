import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { exampleAudit } from "./test-audit.ts";

it("scopes each read key to one project's summaries and supports revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "client-report-test-"));
  vi.stubEnv("DATA_DIR", dir);
  const { db, saveAudit, saveProject } = await import("./db.ts");
  try {
    const { createReportKey, readClientReport, reportKeys, revokeReportKey } = await import("./client-reports.ts");
    const projectId = saveProject("owner", exampleAudit.config);
    expect(createReportKey("other", projectId, "Client", 0)).toBeNull();
    const grant = createReportKey("owner", projectId, "Client", 0)!;
    if (typeof grant.key !== "string") throw new Error("Expected an access key");
    saveAudit({ ...exampleAudit, projectId, ownerId: "owner" });
    saveAudit({ ...exampleAudit, id: "unrelated", projectId, ownerId: "other" });
    expect(readClientReport(grant.key, 0)?.reports).toHaveLength(1);
    expect(JSON.stringify(readClientReport(grant.key, 0))).not.toContain(exampleAudit.findings[0].recommendation);
    const report = {
      auditVersion: "2", mode: "visible", ruleVersion: "2.0.0", measuredAt: "2026-12-01T00:00:00Z",
      overall: { score: null, state: "insufficient", availableWeight: 25 },
      categories: [], checks: [],
      crawl: { discovered: null, analyzed: 0, eligible: 0, coverage: null, limits: { pages: 1, depth: null }, skipped: [] },
      visibility: { organic: { observations: 0, latestAt: null, sources: [] }, ai: { observations: 0, latestAt: null, sources: [] } },
      baseline: { score: 90, scores: [] },
    } as const;
    saveAudit({ ...exampleAudit, id: "v2", createdAt: report.measuredAt, projectId, ownerId: "owner", score: 90,
      auditV2: { ...report, categories: [], checks: [], crawl: { ...report.crawl, skipped: [] },
        visibility: { organic: { ...report.visibility.organic, sources: [] }, ai: { ...report.visibility.ai, sources: [] } },
        baseline: { ...report.baseline, scores: [] } } });
    expect(readClientReport(grant.key, 0)?.reports).toMatchObject([
      { score: null, auditVersion: "2", ruleVersion: "2.0.0", scoreState: "insufficient", findings: 0 },
      { auditVersion: "legacy", scoreState: null },
    ]);
    expect(reportKeys("owner", projectId, 0)).toHaveLength(1);
    expect(JSON.stringify(reportKeys("owner", projectId, 0))).not.toContain(grant.key);
    expect(readClientReport(grant.key, 31 * 86_400_000)).toBeNull();
    const id = reportKeys("owner", projectId, 0)![0].id;
    expect(revokeReportKey("other", projectId, id)).toBe(false);
    expect(revokeReportKey("owner", projectId, id)).toBe(true);
    expect(readClientReport(grant.key, 0)).toBeNull();
  } finally {
    db.close();
    delete (globalThis as typeof globalThis & { radarDb?: unknown }).radarDb;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
