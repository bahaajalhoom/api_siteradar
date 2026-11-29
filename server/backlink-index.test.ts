import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("public backlink observations", () => {
  it("records actual external anchors, confirms loss on a revisit, and ignores restricted evidence", async () => {
    const directory = mkdtempSync(join(tmpdir(), "siteradar-backlink-index-"));
    vi.stubEnv("DATA_DIR", directory);
    const { db } = await import("./db.ts");
    try {
      const { observePublicBacklinks, publicBacklinks } = await import("./backlink-index.ts");
      const source = "https://source.example/articles/test";
      const target = "https://target.example/";
      const old = "2026-01-01T00:00:00.000Z";
      const later = "2026-01-02T00:00:00.000Z";
      observePublicBacklinks(source, `<a href="${target}#header" rel="sponsored">Example <b>anchor</b></a><a href="${target}?token=private">skip</a>`, old);
      expect(publicBacklinks(target)).toMatchObject({
        summary: { active: 1, referringDomains: 1, lost: 0 },
        links: [{ target, source, anchor: "Example anchor", rel: "sponsored", firstSeen: old, lostAt: null }],
      });
      observePublicBacklinks(source + "?token=private", `<a href="${target}">skip</a>`, later);
      observePublicBacklinks(source, '<meta name="robots" content="noindex">', later);
      expect(publicBacklinks(target).summary).toMatchObject({ active: 1, lost: 0 });
      observePublicBacklinks(source, "<p>Link removed</p>", later);
      expect(publicBacklinks(target)).toMatchObject({ summary: { active: 0, lost: 1 }, links: [{ lostAt: later }] });
      observePublicBacklinks(source, `<a href="${target}">back</a>`, old);
      expect(publicBacklinks(target).summary).toMatchObject({ active: 0, lost: 1 });
    } finally {
      db.close();
      delete (globalThis as typeof globalThis & { radarDb?: unknown }).radarDb;
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
