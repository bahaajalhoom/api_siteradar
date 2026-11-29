import { describe, expect, it } from "vitest";
import { analyzeHtml } from "./checks.ts";

const arabic = "تعرّف على الخدمات المتاحة لدينا وطريقة اختيار الخدمة المناسبة لموقعك الإلكتروني";
const rules = (html: string, status = 200) =>
  analyzeHtml(html, "https://example.com/", status).findings.map(({ rule }) => rule).filter(rule => rule.startsWith("AR-"));

describe("Arabic audit observations", () => {
  it("reports evidence for language, direction, encoding, and hreflang", () => {
    expect(rules(`<html lang="en" dir="ltr"><head><meta charset="windows-1256"><link rel="alternate" hreflang="ar_SA" href="https://example.com/ar"></head><body>${arabic} �</body></html>`)).toEqual([
      "AR-HREFLANG-001", "AR-LANG-001", "AR-DIR-001", "AR-ENCODING-001", "AR-CHARSET-001",
    ]);
  });

  it("accepts declared Arabic and RTL and leaves short multilingual content alone", () => {
    expect(rules(`<html lang="ar-SA" dir="rtl"><head><meta charset="UTF-8"><link rel="alternate" hreflang="ar-SA" href="https://example.com/ar"></head><body>${arabic}</body></html>`)).toEqual([]);
    expect(rules('<html lang="en"><body>Welcome to our website. العربية</body></html>')).toEqual([]);
    expect(rules(`<html lang="ar"><body>${arabic}</body></html>`, 404)).toEqual([]);
  });
  it("checks alternate targets and cross-language canonical from the English version too", () => {
    const english = '<html lang="en"><head><link rel="alternate" hreflang="ar" href="https://example.com/ar">'
      + '<link rel="alternate" hreflang="ar" href="https://example.com/ar2">'
      + '<link rel="alternate" hreflang="en" href="/en">'
      + '<link rel="canonical" href="/ar"></head><body>Home</body></html>';
    expect(rules(english)).toEqual(["AR-HREFLANG-002", "AR-HREFLANG-003", "AR-CANONICAL-001"]);
    expect(rules(`<html lang="fa"><body>${arabic}</body></html>`)).toEqual([]);
  });
});
