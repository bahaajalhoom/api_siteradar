import { expect, it } from "vitest";
import { analyzeHtml } from "./checks.ts";

it("reports an unanswered heading under AEO", () => {
  const { findings } = analyzeHtml("<main><h2>كيف أبدأ؟</h2><h2>الدعم</h2></main>", "https://example.com/", 200);
  expect(findings).toContainEqual(expect.objectContaining({ category: "AEO", evidence: expect.stringContaining("كيف أبدأ؟") }));
});

it("reports an unattributed quotation under AIO", () => {
  const { findings } = analyzeHtml("<main><blockquote><p>Measured results improved after the change.</p></blockquote></main>", "https://example.com/", 200);
  expect(findings).toContainEqual(expect.objectContaining({ category: "AIO", evidence: expect.stringContaining("Measured results") }));
});
