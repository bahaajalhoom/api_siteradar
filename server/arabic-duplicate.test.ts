import { describe, expect, it } from "vitest";
import { analyzeHtml } from "./checks.ts";
import { collectCrawlInsights } from "./crawl-insights.ts";

describe("Arabic duplicate content observations", () => {
  it("finds distinct raw text with the same Arabic text after removing diacritics", () => {
    const crawl = collectCrawlInsights("https://example.test");
    const plain = "هذا تقرير فني يشرح خطوات التحقق من أداء الصفحة وتجربة المستخدم. ".repeat(8);
    for (const [index, body] of [plain, plain.replaceAll("تقرير", "تَقْـرِير"), plain.replaceAll("الصفحة", "الموقع")].entries()) {
      const { page, links, contentFingerprint, arabicFingerprint } = analyzeHtml(
        `<html lang="ar" dir="rtl"><main><p>${body}</p></main></html>`, `https://example.test/ar/${index}`, 200);
      crawl.recordPage({ ...page, links, contentFingerprint, arabicFingerprint });
    }
    expect(crawl.findings().filter(row => row.rule === "AR-CRAWL-DUPLICATE-001")).toMatchObject([
      { pages: ["https://example.test/ar/0", "https://example.test/ar/1"], kind: "Needs review" },
    ]);
  });
});
