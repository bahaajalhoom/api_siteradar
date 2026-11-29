import { expect, it } from "vitest";
import { normalizeScanUrl, parseScanUrlList } from "./crawl-scope.ts";

it("imports URL lists and CSVs, keeps queries, removes fragments, and deduplicates", () => {
  const origin = "https://example.test";
  expect(parseScanUrlList('URL,Title\n"/store?q=a,b","Store"\n/foo#intro\n/foo\n', origin)).toEqual([
    "https://example.test/store?q=a,b", "https://example.test/foo",
  ]);
  expect(() => parseScanUrlList("/valid\nhttps://other.test/page", origin)).toThrow();
  expect(normalizeScanUrl("https://user@example.test/", origin)).toBeNull();
});

it("accounts for checked URLs separately from skips and scans stopped by a budget", async () => {
  const { createCrawlLedger } = await import("./crawl-ledger.ts");
  const ledger = createCrawlLedger();
  ["first", "blocked", "later"].forEach(ledger.discover);
  ledger.set("first", "checked");
  ledger.set("blocked", "robots");
  expect(ledger.report("time_limit", false)).toEqual({
    discovered: 3, checked: 1, skipped: [
      { reason: "robots", count: 1, examples: ["blocked"] },
      { reason: "time_limit", count: 1, examples: ["later"] },
    ],
  });
});
