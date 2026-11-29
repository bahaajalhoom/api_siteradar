import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exampleAudit } from "./test-audit.ts";

it("grounds drafts in saved evidence and limits retries per account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seo-draft-test-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("OLLAMA_BASE_URL", "https://ollama.example.test");
  const { db } = await import("./db.ts");
  try {
    const { seoDraft, reserveSeoDraft } = await import("./seo-draft.ts");
    const page = exampleAudit.pages[0];
    const mocked = vi.fn(async () => Response.json({ message: { content: JSON.stringify({
      sourceQuote: "Fixture", title: "Fixture draft", description: "A valid summary", improvement: "Clarify the page purpose",
    }) } }));
    vi.stubGlobal("fetch", mocked);
    await expect(seoDraft(exampleAudit, page, "en")).resolves.toMatchObject({ title: "Fixture draft" });
    mocked.mockImplementationOnce(async () => Response.json({ message: { content: JSON.stringify({
      sourceQuote: "invented quote", title: "Unsupported title", description: "Invalid", improvement: "Invalid",
    }) } }));
    await expect(seoDraft(exampleAudit, page, "en")).rejects.toThrow("matching source quote");
    for (let i = 0; i < 5; i++) expect(reserveSeoDraft("draft-user", 0)).toBe(true);
    expect(reserveSeoDraft("draft-user", 599_999)).toBe(false);
    expect(reserveSeoDraft("other-user", 599_999)).toBe(true);
    expect(reserveSeoDraft("draft-user", 600_000)).toBe(true);
  } finally {
    db.close();
    delete (globalThis as typeof globalThis & { radarDb?: unknown }).radarDb;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
