import { expect, it } from "vitest";
import { analyzeHtml } from "./checks.ts";

it("inspects the FAQ after an earlier empty main landmark", () => {
  const report = analyzeHtml("<main></main><main><details><summary>Can I export?</summary><p>Export the report from the project menu.</p></details></main>", "https://example.com/", 200);
  expect(report.positives.some(f => f.rule === "AEO-ANSWER-001")).toBe(true);
});

it("ignores question-shaped content in hidden landmarks", () => {
  const report = analyzeHtml("<div hidden><main><h2>Hidden question?</h2></main></div>", "https://example.com/", 200);
  expect(report.findings.some(f => f.rule === "AEO-ANSWER-001")).toBe(false);
});

it("detects an FAQ answer inside a closed native disclosure", () => {
  const html = "<main><details><summary>كيف أبدأ؟</summary><p>افتح مشروعًا جديدًا وأضف رابط الموقع.</p></details></main>";
  const report = analyzeHtml(html, "https://example.com/faq", 200);
  expect(report.positives.some(f => f.rule === "AEO-ANSWER-001")).toBe(true);
});

it("reports a Google snippet opt-out with the exact directive as AIO evidence", () => {
  const report = analyzeHtml("<meta name='googlebot' content='max-snippet:0'><main><p>Content</p></main>", "https://example.com/", 200);
  expect(report.findings).toContainEqual(expect.objectContaining({
    rule: "AIO-GOOGLE-SNIPPET-001", category: "AIO", evidence: expect.stringContaining("max-snippet:0"),
  }));
});

it("does not apply another bot's snippet opt-out to Google", () => {
  const report = analyzeHtml("<main><p>Content</p></main>", "https://example.com/", 200, "bingbot: nosnippet");
  expect(report.findings.some(f => f.rule === "AIO-GOOGLE-SNIPPET-001")).toBe(false);
});

it("does not count a CTA by itself as answer text", () => {
  const report = analyzeHtml("<main><h2>How do I start?</h2><a href='/signup'>Sign up</a></main>", "https://example.com/", 200);
  expect(report.findings.some(f => f.rule === "AEO-ANSWER-001")).toBe(true);
  expect(report.positives.some(f => f.rule === "AEO-ANSWER-001")).toBe(false);
});

it("recognizes answer text even when a standalone action precedes it", () => {
  const report = analyzeHtml("<main><h2>كيف أبدأ؟</h2><button>ابدأ</button><p>افتح إعدادات المشروع وأضف عنوان موقعك.</p></main>", "https://example.com/", 200);
  expect(report.positives.some(f => f.rule === "AEO-ANSWER-001")).toBe(true);
});

it("does not treat an invalid cite protocol as attribution", () => {
  const report = analyzeHtml("<main><blockquote cite='mailto:someone@example.com'>A quoted sentence.</blockquote></main>", "https://example.com/", 200);
  expect(report.findings.some(f => f.rule === "AIO-CITATION-001")).toBe(true);
});

it("reports an unanswered heading under AEO", () => {
  const { findings } = analyzeHtml("<main><h2>كيف أبدأ؟</h2><h2>الدعم</h2></main>", "https://example.com/", 200);
  expect(findings).toContainEqual(expect.objectContaining({ category: "AEO", evidence: expect.stringContaining("كيف أبدأ؟") }));
});

it("reports an unattributed quotation under AIO", () => {
  const { findings } = analyzeHtml("<main><blockquote><p>Measured results improved after the change.</p></blockquote></main>", "https://example.com/", 200);
  expect(findings).toContainEqual(expect.objectContaining({ category: "AIO", evidence: expect.stringContaining("Measured results") }));
});
