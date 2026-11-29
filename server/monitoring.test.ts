import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import type { Audit } from "../lib/types.ts";

it("queues one daily audit, protects other accounts, and compares measured changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "monitoring-test-"));
  vi.stubEnv("DATA_DIR", dir);
  const { db, saveProject, claimAudit, saveAudit } = await import("./db.ts");
  try {
    const { monitoringSettings, setMonitoring, queueDueMonitoring, monitoringChanges } = await import("./monitoring.ts");
    const url = "https://example.test/";
    const config = { url, country: "United States", language: "English", device: "Mobile", maxPages: 1, keywords: ["example"], authorized: true };
    const id = saveProject("owner", config);
    expect(setMonitoring("other", id, 1)).toBeNull();
    const settings = setMonitoring("owner", id, 1);
    const due = Date.parse(settings!.nextAt!);
    queueDueMonitoring(due - 1);
    expect(claimAudit()).toBeNull();
    queueDueMonitoring(due);
    queueDueMonitoring(due);
    const scan = claimAudit()!;
    expect(scan).toMatchObject({ ownerId: "owner", projectId: id, scheduled: true, config });
    expect(claimAudit()).toBeNull();
    expect(monitoringSettings("owner", id)?.nextAt).toBe(new Date(due + 86_400_000).toISOString());
    saveAudit({ ...scan, status: "completed" });
    setMonitoring("owner", id, 0);
    queueDueMonitoring(due + 86_400_000);
    expect(claimAudit()).toBeNull();

    const page = { url, status: 200, title: "Prior title", description: "", h1: [], canonical: "", words: 1, issues: 0, indexable: true, schema: [] };
    const rank = { phrase: "example", position: 3, checkedAt: "2026-11-29", searched: 12, url, results: [] };
    const before = { ...scan, pages: [page], rankings: [rank] } as Audit;
    const after = { ...before, pages: [{ ...page, title: "Updated", indexable: false }], rankings: [{ ...rank, position: null }] };
    expect(monitoringChanges(after, before).map(change => change.kind)).toEqual(["noindex", "title", "rank-missing"]);
    expect(monitoringChanges({ ...after, rankings: [{ ...rank, position: null, coverageNote: "partial" }] }, before)
      .map(change => change.kind)).toEqual(["noindex", "title"]);
  } finally {
    db.close();
    delete (globalThis as typeof globalThis & { radarDb?: unknown }).radarDb;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
