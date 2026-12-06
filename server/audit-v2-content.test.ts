import { describe, expect, it } from "vitest";
import type { AuditV2PageInput } from "../lib/audit-v2.ts";
import { auditV2Content } from "./audit-v2-content.ts";

const url = (path: string) => `https://example.test${path}`;
const page = (path: string, body: string, status = 200): AuditV2PageInput => ({
  url: url(path),
  status,
  html: `<!doctype html><html><body><main>${body}</main></body></html>`,
});
const jsonLd = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const matching = (checks: ReturnType<typeof auditV2Content>, ruleId: string) =>
  checks.filter(check => check.ruleId === ruleId);

describe("auditV2Content", () => {
  it("keeps short-page and intent judgments provisional and makes exclusions explicit", () => {
    const checks = auditV2Content([
      page("/guide", `<h1>Guide</h1><article><p>Follow these steps.</p></article>`),
      page("/error", "<p>Error</p>", 503),
      page("/private", '<meta name="robots" content="noindex"><p>Private</p>'),
      { url: url("/plain"), status: 200, html: "Plain text response" },
    ]);
    expect(matching(checks, "CONTENT-THIN-CANDIDATE")).toEqual([expect.objectContaining({
      category: "content", status: "needs_review", eligibleUrls: [url("/guide")],
      affectedUrls: [url("/guide")], confidence: expect.any(Number),
    })]);
    expect(matching(checks, "CONTENT-PAGE-CLASSIFICATION")).toContainEqual(expect.objectContaining({
      status: "needs_review", severity: "notice",
      evidence: [expect.objectContaining({ observedValue: expect.stringContaining("Article / Guide") })],
    }));
    expect(matching(checks, "CONTENT-QUALITY-REVIEW")).toContainEqual(expect.objectContaining({ status: "unknown" }));
    expect(auditV2Content([])).toEqual([]);
  });

  it("compares Arabic main text without diacritics or elongation and preserves digits and punctuation", () => {
    const body = "يوضح الدليل طريقة صيانة الجهاز وتنظيف الغطاء وتغيير الفلتر ومراجعة دليل التشغيل. افصل الكهرباء أولاً ثم افحص الحساس واتبع الخطوات الموضحة لضمان سلامة الاستخدام واستمرار عمل المنتج تحت الظروف العادية لفترة طويلة. تواصل مع الدعم إذا ظهرت الرسالة مرة أخرى.";
    const checks = auditV2Content([
      page("/a", `<p>${body} رقم 1.</p>`),
      page("/b", `<p>${body.replace("الدليل", "الدَّلِـيل")} رقم 1.</p>`),
      page("/c", `<p>${body} رقم 2!</p>`),
      page("/short", "<p>نعم.</p>"),
    ]);
    const exact = matching(checks, "CONTENT-DUPLICATE-EXACT").find(check => check.status === "needs_review");
    expect(exact?.affectedUrls).toEqual([url("/a"), url("/b")]);
    const near = matching(checks, "CONTENT-DUPLICATE-NEAR").find(check => check.status === "needs_review");
    expect(near?.affectedUrls).toContain(url("/c"));
    expect(near?.evidence[0].observedValue).toMatch(/similarity/i);
    expect(near?.rootCauseGroup).toBe(exact?.rootCauseGroup);
  });

  it("bounds question answers, supports Arabic questions, and leaves quality under review", () => {
    const checks = auditV2Content([
      page("/valid", "<h2>How do I reset the router?</h2><p>Reset the router by holding its recessed reset button for ten seconds.</p>"),
      page("/one", "<h2>هل أستطيع إعادة ضبط الجهاز؟</h2><p>نعم</p>"),
      page("/generic", "<h2>How do I reset the router?</h2><p>It depends on your setup. Contact support for more information.</p>"),
      page("/unrelated", "<h2>How do I reset the router?</h2><p>Our team sells premium smartphones and accessories every day.</p>"),
      page("/far", "<h2>How do I reset the router?</h2><div><h3>Shipping information</h3><p>Reset the router by holding its reset button for ten seconds.</p></div>"),
      page("/none", "<h2>Contact</h2><p>Our office opens on weekdays.</p>"),
    ]);
    const affected = (id: string, status: string) => matching(checks, id).find(check => check.status === status)?.affectedUrls;
    expect(affected("AEO-QUESTION-UNANSWERED", "observed")).toEqual([url("/far")]);
    expect(affected("AEO-ANSWER-VAGUE", "needs_review")).toEqual([url("/generic"), url("/one")]);
    expect(affected("AEO-ANSWER-LOW-RELEVANCE", "needs_review")).toEqual([url("/unrelated")]);
    expect(affected("AEO-ANSWER-QUALITY", "unknown")).toContain(url("/valid"));
    expect(affected("AEO-QUESTION-DATA", "unknown")).toContain(url("/none"));
  });

  it("compares an FAQ question with its own visible answer, including graph nodes and collapsed details", () => {
    const faq = {
      "@type": "FAQPage",
      mainEntity: { "@type": "Question", name: "Can I return an item?",
        acceptedAnswer: { "@type": "Answer", text: "<p>Return an item within 30 days.</p>" } },
    };
    const markup = jsonLd({ "@graph": [faq] });
    const checks = auditV2Content([
      page("/ok", `<details><summary>Can I return an item?</summary><p>Return an item within 30 days.</p></details>${markup}`),
      page("/wrong", `<h2>Can I return an item?</h2><p>Return an item within 7 days.</p><h2>Other policy</h2><p>Return an item within 30 days.</p>${markup}`),
      page("/hidden", `<details hidden><summary>Can I return an item?</summary><p>Return an item within 30 days.</p></details>${markup}`),
      page("/optional", "<h1>Home</h1>"),
    ]);
    expect(matching(checks, "AEO-FAQ-MARKUP-MISMATCH")).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "passed", eligibleUrls: [url("/hidden"), url("/ok"), url("/wrong")] }),
      expect.objectContaining({ status: "needs_review", affectedUrls: [url("/hidden"), url("/wrong")] }),
      expect.objectContaining({ status: "not_applicable", affectedUrls: [url("/optional")] }),
    ]));
  });

  it("checks JSON-LD syntax and graph ID conflicts without treating markup as proof of GEO quality", () => {
    const checks = auditV2Content([
      page("/bad", '<script type="application/ld+json">{bad</script>'),
      page("/scalar", jsonLd([true])),
      page("/missing", jsonLd({ "@type": "Product" })),
      page("/graph", `<h1>Alpha</h1>${jsonLd([{ "@graph": [
        { "@id": "#brand", "@type": "Organization", name: "Alpha" },
        { "@id": url("/graph") + "#brand", "@type": "Organization", name: "Beta" },
        { "@id": "#brand" },
      ] }])}`),
      page("/one", jsonLd({ "@id": "/#company", "@type": "Organization", name: "Alpha" })),
      page("/two", jsonLd({ "@id": "/#company", "@type": "Organization", name: "Beta" })),
      page("/optional", "<p>Text</p>"),
    ]);
    expect(matching(checks, "GEO-SCHEMA-INVALID")).toContainEqual(expect.objectContaining({
      status: "observed", affectedUrls: [url("/bad"), url("/scalar")],
    }));
    expect(matching(checks, "GEO-SCHEMA-REQUIRED-PROPERTY")).toContainEqual(expect.objectContaining({
      status: "needs_review", affectedUrls: [url("/missing")],
    }));
    expect(matching(checks, "GEO-SCHEMA-DUPLICATE-CONFLICT")).toContainEqual(expect.objectContaining({
      status: "needs_review", affectedUrls: [url("/graph"), url("/one"), url("/two")],
    }));
    expect(matching(checks, "GEO-READINESS-REVIEW")).toContainEqual(expect.objectContaining({ status: "unknown" }));
  });

  it("checks citation links only against crawl observations and reports missing sources separately", () => {
    const checks = auditV2Content([
      page("/valid", '<blockquote cite="/source#results">Quote</blockquote>'),
      page("/broken", '<figure><blockquote>Quote</blockquote><figcaption><a href="/gone">Source</a></figcaption></figure>'),
      page("/remote", '<blockquote cite="https://source.test/doc">Quote</blockquote>'),
      page("/none", "<p><q>Quote</q> <cite>Source title</cite></p>"),
      page("/bad-url", '<blockquote cite="javascript:void(0)">Quote</blockquote>'),
      page("/rate-limited", '<blockquote cite="/limited">Quote</blockquote>'),
      page("/source", "<p>Source material</p>"),
      page("/gone", "<p>Missing</p>", 404),
      page("/limited", "<p>Try later</p>", 429),
    ]);
    expect(matching(checks, "AIO-CITATION-BROKEN-SOURCE")).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "aio", status: "observed", affectedUrls: [url("/broken")] }),
      expect.objectContaining({ status: "passed", eligibleUrls: [url("/broken"), url("/valid")] }),
      expect.objectContaining({ status: "unknown", affectedUrls: [url("/rate-limited"), url("/remote")] }),
    ]));
    expect(matching(checks, "AIO-CITATION-MISSING-SOURCE")).toContainEqual(expect.objectContaining({
      status: "observed", affectedUrls: [url("/bad-url"), url("/none")],
    }));
    expect(matching(checks, "AIO-CITATION-CLAIM-MISMATCH")).toContainEqual(expect.objectContaining({
      status: "unknown", severity: "notice", affectedUrls: expect.arrayContaining([url("/valid")]),
    }));
    expect(checks.filter(check => check.ruleId.startsWith("AIO-")).every(check => check.category === "aio")).toBe(true);
  });

  it("checks supplied llms.txt as optional evidence and leaves a file outside the sample unknown", () => {
    const home = page("/", "<h1>Homepage</h1>");
    expect(matching(auditV2Content([home]), "GEO-LLMS-TXT-OPTIONAL-MISSING")).toEqual([]);
    expect(matching(auditV2Content([home, { url: url("/llms.txt"), status: 503, html: "" }]), "GEO-LLMS-TXT-OPTIONAL-MISSING")).toContainEqual(
      expect.objectContaining({ status: "unknown", severity: "notice" }),
    );
    const missing = { url: url("/llms.txt"), status: 404, html: "" };
    expect(matching(auditV2Content([home, missing]), "GEO-LLMS-TXT-OPTIONAL-MISSING")).toContainEqual(
      expect.objectContaining({ status: "observed", severity: "notice", scope: "site" }),
    );
    const file = { url: url("/llms.txt"), status: 200, html: "# Example\n\n> TODO: replace with your site summary\n\n## Docs\n- [Missing](/gone)\n- [Home](/)" };
    const checks = auditV2Content([home, file, page("/gone", "", 410)]);
    expect(matching(checks, "GEO-LLMS-TXT-PLACEHOLDER")).toContainEqual(expect.objectContaining({ status: "observed" }));
    expect(matching(checks, "GEO-LLMS-TXT-BROKEN-LINK")).toContainEqual(expect.objectContaining({ status: "observed" }));
    expect(matching(checks, "GEO-LLMS-TXT-OPTIONAL-MISSING")).toContainEqual(expect.objectContaining({ status: "passed" }));
  });

  it("returns stable, bounded evidence without publishing raw semantic text or link credentials", () => {
    const inputs = [
      page("/a", '<blockquote cite="https://user:password@source.test/doc?token=abc#target">private@example.test</blockquote>'),
      page("/b", "<h2>What is private@example.test?</h2><p>Call +1 234 567 8910</p>"),
    ];
    const checks = auditV2Content(inputs);
    expect(checks).toEqual(auditV2Content([...inputs].reverse()));
    expect(new Set(checks.map(check => check.dedupeKey)).size).toBe(checks.length);
    for (const check of checks) {
      expect(check.ruleVersion).toBeTruthy();
      expect(check.source).toBeTruthy();
      expect(check.evidence.length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(checks)).not.toMatch(/private@example|password|token=abc|567 8910/);
  });
});

describe("auditV2Content scoring and crawl edges", () => {
  it("uses every tested page in the denominator for content and answer signals", () => {
    const checks = auditV2Content([
      page("/question", "<h2>How do I reset my router?</h2><p>Yes.</p>"),
      page("/answer", "<h2>How do I reset my router?</h2><p>Yes, reset the router by holding the recessed button for ten seconds.</p>"),
      page("/long", "<p>" + "Longer text used for page eligibility. ".repeat(10) + "</p>"),
    ]);
    expect(matching(checks, "CONTENT-THIN-CANDIDATE")).toContainEqual(expect.objectContaining({
      status: "needs_review", eligibleUrls: [url("/answer"), url("/long"), url("/question")],
    }));
    expect(matching(checks, "AEO-ANSWER-VAGUE")).toContainEqual(expect.objectContaining({
      status: "needs_review", affectedUrls: [url("/question")], eligibleUrls: [url("/answer"), url("/question")],
    }));
    expect(matching(checks, "AEO-ANSWER-LOW-RELEVANCE")).toContainEqual(expect.objectContaining({
      severity: "notice", status: "passed", eligibleUrls: [url("/answer")],
    }));
  });

  it("only applies indexing directives for all agents and Googlebot", () => {
    const checks = auditV2Content([
      { ...page("/other", "<p>Public page</p>"), robotsHeader: ["otherbot: noindex, nofollow"] },
      { ...page("/google", "<p>Google-only exclusion</p>"), robotsHeader: ["googlebot: nofollow, noindex"] },
      { ...page("/global", "<p>Excluded</p>"), robotsHeader: ["noindex"] },
      { ...page("/other-meta", '<meta name="otherbot" content="noindex"><p>Public page</p>') },
    ]);
    expect(matching(checks, "CONTENT-QUALITY-REVIEW")).toContainEqual(expect.objectContaining({
      affectedUrls: [url("/other"), url("/other-meta")],
    }));
  });

  it("keeps explicit translations and canonical aliases outside duplicate comparisons", () => {
    const body = "Detailed maintenance instructions show how to clean filters, calibrate sensors and install updates safely. "
      + "Follow each step in the order shown before restarting the device.";
    const localized = (path: string, language: string, extra = "") => ({
      ...page(path, ""),
      html: '<html lang="' + language + '"><head>' + extra + "</head><body><p>" + body + "</p></body></html>",
    });
    const checks = auditV2Content([
      localized("/en", "en"),
      localized("/ar", "ar"),
      localized("/alias", "en", '<link rel="canonical" href="/en">'),
    ]);
    expect(matching(checks, "CONTENT-DUPLICATE-EXACT").filter(check => check.status === "needs_review")).toEqual([]);
    expect(matching(checks, "CONTENT-QUALITY-REVIEW")).toContainEqual(expect.objectContaining({
      affectedUrls: [url("/ar"), url("/en")],
    }));
  });

  it("handles unknown schema type names and resolves local FAQ graph references", () => {
    const checks = auditV2Content([
      page("/type", jsonLd({ "@type": ["constructor", "__proto__", "toString"] })),
      page("/faq", `<details><summary>Can I return an item?</summary><p>Return an item within 30 days.</p></details>${jsonLd({
        "@graph": [
          { "@type": "FAQPage", mainEntity: [{ "@id": "#question" }] },
          { "@id": "#question", "@type": "Question", name: "Can I return an item?", acceptedAnswer: { "@id": "#answer" } },
          { "@id": "#answer", "@type": "Answer", text: "Return an item within 30 days." },
        ],
      })}`),
    ]);
    expect(matching(checks, "AEO-FAQ-MARKUP-MISMATCH")).toContainEqual(expect.objectContaining({
      status: "passed", eligibleUrls: [url("/faq")],
    }));
    expect(matching(checks, "GEO-SCHEMA-INVALID")).toContainEqual(expect.objectContaining({
      status: "passed", eligibleUrls: [url("/faq"), url("/type")],
    }));
  });

  it("keeps absence of optional markup and sources from creating a quality score", async () => {
    const { scoreAuditV2 } = await import("../lib/audit-v2.ts");
    const sample = ["/a", "/b", "/c"].map(path => page(path, "<p>" + "Full text without a question. ".repeat(10) + "</p>"));
    const checks = auditV2Content(sample);
    const scores = scoreAuditV2({ checks, sampleUrls: sample.map(input => input.url), siteCoverage: 1 });
    expect(scores.categories.filter(category => ["aeo", "geo", "aio"].includes(category.category))).toEqual(
      expect.arrayContaining(["aeo", "geo", "aio"].map(category => expect.objectContaining({
        category, score: null, state: "insufficient",
      }))),
    );
  });
});
