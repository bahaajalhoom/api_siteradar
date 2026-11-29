import { describe, expect, it } from "vitest";
import { analyzeHtml } from "./checks.ts";

const origin = "https://example.test";
const arabic = "تعرّف على الخدمات المتاحة لدينا وطريقة اختيار الخدمة المناسبة لموقعك الإلكتروني";
const alternate = (lang: string, href: string) => `<link rel="alternate" hreflang="${lang}" href="${href}">`;

function page(lang: string, dir: string, head: string, body: string) {
  return `<!doctype html><html lang="${lang}" dir="${dir}"><head>
    <title>دليل الخدمات</title><meta name="description" content="دليل الخدمات المتاحة">
    ${head}</head><body><main><h1>دليل الخدمات</h1><h2>الخدمات المتاحة</h2><p>${body}</p></main></body></html>`;
}

function findings(html: string, url: string, status = 200) {
  return analyzeHtml(html, url, status).findings.filter(({ rule }) => rule.startsWith("AR-"));
}

describe("Arabic technical SEO", () => {
  it("reports a missing self-reference with the page URL and language", () => {
    const url = `${origin}/ar/دليل`;
    const html = page("ar-SA", "rtl", alternate("en", `${origin}/en/guide`), arabic);
    expect(findings(html, url)).toEqual([
      expect.objectContaining({ rule: "AR-HREFLANG-004", pages: [url], evidence: expect.stringContaining("ar-SA") }),
    ]);
  });

  it("requires a same-language self-reference with a valid absolute URL", () => {
    const url = `${origin}/ar/دليل`;
    const english = alternate("en", `${origin}/en/guide`);
    expect(findings(page("ar", "rtl", english + alternate("en-GB", url), arabic), url).map(({ rule }) => rule))
      .toEqual(["AR-HREFLANG-004"]);
    expect(findings(page("ar", "rtl", english + alternate("ar", "/ar/دليل"), arabic), url).map(({ rule }) => rule))
      .toEqual(["AR-HREFLANG-002", "AR-HREFLANG-004"]);
    expect(findings(page("ar", "rtl", english + alternate("ar-EG", new URL(url).href), arabic), url)).toEqual([]);
  });

  it("reports the charset from legacy Content-Type metadata", () => {
    const url = `${origin}/ar`;
    const legacy = (charset: string) => `<meta http-equiv="Content-Type" content='text/html; Charset = "${charset}"'>`;
    expect(findings(page("ar", "rtl", legacy("windows-1256"), arabic), url)).toEqual([
      expect.objectContaining({ rule: "AR-CHARSET-001", evidence: expect.stringContaining('windows-1256') }),
    ]);
    expect(findings(page("ar", "rtl", legacy("UTF-8"), arabic), url)).toEqual([]);
  });

  it("preserves Arabic finding rules and page attribution across 600 localized pages", () => {
    const results = Array.from({ length: 60 }, (_, index) => {
      const ar = `${origin}/ar/الخدمات/${index}`;
      const en = `${origin}/en/services/${index}`;
      const linkToArabic = alternate("ar-SA", ar);
      const linkToEnglish = alternate("en", en);
      const complete = linkToArabic + linkToEnglish;
      const english = "Find the services that are available and learn how to choose the best option for your website.";
      const corpus: [string, string, number, string[]][] = [
        [ar, page("ar-SA", "rtl", complete, arabic), 200, []],
        [en, page("en", "ltr", complete, english), 200, []],
        [ar, page("ar-SA", "rtl", linkToEnglish, arabic), 200, ["AR-HREFLANG-004"]],
        [en, page("en", "ltr", linkToArabic, english), 200, ["AR-HREFLANG-004"]],
        [ar, page("ar-SA", "ltr", '<meta charset="windows-1256">', `${arabic} �`), 200,
          ["AR-DIR-001", "AR-ENCODING-001", "AR-CHARSET-001"]],
        [ar, page("ar", "rtl", '<meta http-equiv="content-type" content="text/html; charset=iso-8859-6">', arabic), 200,
          ["AR-CHARSET-001"]],
        [ar, page("ar", "rtl", alternate("ar_SA", ar) + alternate("en", "/en/services"), arabic), 200,
          ["AR-HREFLANG-001", "AR-HREFLANG-002"]],
        [ar, page("ar-SA", "rtl", `${linkToEnglish}<link rel="canonical" href="${en}">`, arabic), 200,
          ["AR-CANONICAL-001"]],
        [`${origin}/fa/${index}`, page("fa", "rtl", "", "راهنمای انتخاب خدمات مناسب برای وب‌سایت شما و بررسی امکانات موجود"), 200, []],
        [ar, page("ar", "ltr", linkToEnglish, arabic), 404, []],
      ];

      return corpus.map(([url, html, status, expectedRules], variant) => {
        // Assign unique crawl URLs while retaining each fixture's canonical and alternate relationships.
        const uniqueUrl = `${url}?fixture=${variant}`;
        const uniqueHtml = html.replaceAll(url, uniqueUrl);
        return { url: uniqueUrl, actual: findings(uniqueHtml, uniqueUrl, status), expectedRules };
      });
    }).flat();

    expect(new Set(results.map(({ url }) => url)).size).toBe(600);
    for (const { url, actual, expectedRules } of results) {
      expect(actual.map(({ rule, pages }) => ({ rule, pages })), url)
        .toEqual(expectedRules.map(rule => ({ rule, pages: [url] })));
    }
  });
});
