import { describe, expect, it } from "vitest";
import type { AuditV2PageInput } from "../lib/audit-v2.ts";
import type { Audit } from "../lib/types.ts";
import { buildAuditV2Report, createAuditV2Capture } from "./audit-v2-report.ts";
import { auditV2Technical } from "./audit-v2-technical.ts";

const home = "https://example.test/";
function page(path: string, head = "<title>Home</title>", body = "<h1>Home</h1>", extra: Partial<AuditV2PageInput> = {}): AuditV2PageInput {
  return {
    url: new URL(path, home).href,
    status: 200,
    html: `<!doctype html><html lang="en"><head>${head}</head><body>${body}</body></html>`,
    ...extra,
  };
}

function result(pages: AuditV2PageInput[], ruleId: string, status: string) {
  return auditV2Technical(pages).find(check => check.ruleId === ruleId && check.status === status);
}

describe("Audit v2 technical and on-page checks", () => {
  it("emits evidence and a rule-specific denominator without counting failed or duplicate inputs", () => {
    const pages = [page("/", ""), page("/good"), page("/", ""), page("/error", "", "", { status: 500 })];
    expect(result(pages, "SEO-TITLE-MISSING", "observed")).toMatchObject({
      category: "on_page", scope: "url", affectedUrls: [home], eligibleUrls: [home, home + "good"],
      evidence: [{ url: home, selector: "head title", observedValue: "Absent" }],
      confidence: 1, source: expect.any(String), ruleVersion: expect.any(String),
      dedupeKey: expect.any(String), recommendation: expect.any(String), estimatedEffort: "small",
    });
    expect(result(pages, "SEO-TITLE-MISSING", "passed")).toBeDefined();
    expect(result(pages, "SEO-HTTP-5XX", "observed")?.affectedUrls).toEqual([home + "error"]);
  });

  it("distinguishes empty fields and keeps multiple H1s informational", () => {
    const pages = [page("/", '<title> </title><meta name="description" content="">', "<h1>One</h1><h1>Two</h1><h3>Skipped</h3>")];
    expect(result(pages, "SEO-TITLE-EMPTY", "observed")).toBeDefined();
    expect(result(pages, "SEO-TITLE-MISSING", "observed")).toBeUndefined();
    expect(result(pages, "SEO-DESCRIPTION-EMPTY", "observed")).toBeDefined();
    expect(result(pages, "SEO-H1-MULTIPLE", "observed")?.severity).toBe("notice");
    expect(result(pages, "SEO-HEADING-HIERARCHY-ISSUE", "observed")).toBeDefined();
  });

  it("uses the restrictive Googlebot directives across headers and markup", () => {
    const pages = [
      page("/", '<meta name="ROBOTS" content="index">', "", { robotsHeader: ["bingbot: none, noindex", "googlebot: noindex"] }),
      page("/other", "", "", { robotsHeader: "bingbot: noindex, nofollow" }),
      page("/none", '<meta name="googlebot" content="none">'),
      page("/dates", "", "", { robotsHeader: "unavailable_after: Wed, 25 Jun 2030 15:00:00 GMT, noindex" }),
    ];
    expect(result(pages, "SEO-ROBOTS-CONFLICT", "observed")?.affectedUrls).toEqual([home]);
    expect(result(pages, "SEO-INDEX-NOINDEX", "observed")?.affectedUrls).toEqual([home, home + "dates", home + "none"]);
    expect(result(pages, "SEO-INDEX-NOINDEX", "observed")?.severity).toBe("notice");
    expect(result(pages, "SEO-INDEX-IMPORTANT-NOINDEX", "needs_review")?.affectedUrls).toEqual([home]);
  });

  it("checks canonical outcomes against known targets and marks uncrawled targets unknown", () => {
    const pages = [
      page("/", '<base href="/docs/"><link rel="canonical" href="guide">'),
      page("/docs/guide", '', '', { status: 404 }),
      page("/redirected", '<link rel="canonical" href="/old">'),
      page("/new", "", "", { redirectChain: ["/old", "/new"] }),
      page("/absent", '<link rel="canonical" href="/missing-sample">'),
      page("/noindex-target", '<link rel="canonical" href="/private">'),
      page("/private", '<meta name="robots" content="noindex">'),
      page("/conflict", '<link rel="canonical" href="/one"><link rel="canonical" href="/two">'),
      page("/same", '<link rel="canonical" href="/same"><link rel="canonical" href="/same#intro">'),
      page("/outside", '<link rel="canonical" href="https://elsewhere.test/?token=private">'),
      page("/blank", '<link rel="canonical" href="">'),
    ];
    expect(result(pages, "SEO-CANONICAL-MULTIPLE", "observed")?.affectedUrls).toEqual([home + "conflict"]);
    expect(result(pages, "SEO-CANONICAL-INVALID-TARGET", "observed")?.affectedUrls).toEqual([
      home, home + "blank", home + "noindex-target", home + "redirected",
    ]);
    expect(result(pages, "SEO-CANONICAL-INVALID-TARGET", "unknown")?.evidence).toContainEqual(
      expect.objectContaining({ url: home + "absent", observedValue: expect.stringContaining("not in the sample") }),
    );
    expect(result(pages, "SEO-CANONICAL-INVALID-TARGET", "passed")).toBeDefined();
    expect(result(pages, "SEO-CANONICAL-INVALID-TARGET", "needs_review")?.affectedUrls).toEqual([home + "outside"]);
    expect(JSON.stringify(result(pages, "SEO-CANONICAL-INVALID-TARGET", "needs_review"))).not.toContain("private");
  });

  it("compares original and rendered indexing signals and preserves unknown rendering outcomes", () => {
    const pages = [
      page("/", '<link rel="canonical" href="/new">', "", { originalHtml: '<link rel="canonical" href="/old"><meta name="robots" content="noindex">' }),
      page("/missing"),
      page("/same", '<link rel="canonical" href="/same">', "", { originalHtml: '<link rel="canonical" href="https://example.test/same#part">' }),
    ];
    const change = result(pages, "SEO-JS-INDEXING-CHANGE", "observed");
    expect(change?.affectedUrls).toEqual([home]);
    expect(change?.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ observedValue: expect.stringMatching(/noindex.*absent/i) }),
      expect.objectContaining({ observedValue: expect.stringMatching(/\/old.*\/new/) }),
    ]));
    expect(result(pages, "SEO-JS-INDEXING-CHANGE", "unknown")).toBeDefined();
    expect(result(pages, "SEO-JS-INDEXING-CHANGE", "passed")).toBeDefined();
  });

  it("uses source pages for internal broken links and keeps outside-sample or rate-limited targets unknown", () => {
    const pages = [
      page("/", "", '<a href="/gone#part">Details</a><a href="/gone">Details</a><a href="/not-crawled">Later</a>'),
      page("/second", "", '<a href="/rate">Rate limited</a><a href="https://other.test/">External</a>'),
      page("/third", "", '<a href="/third#top">Jump</a>'),
      page("/gone", "", "", { status: 410 }),
      page("/rate", "", "", { status: 429 }),
    ];
    expect(result(pages, "SEO-HTTP-4XX-INTERNAL", "observed")).toMatchObject({
      affectedUrls: [home], eligibleUrls: [home, home + "third"],
      evidence: [{ url: home, selector: "a[href]", observedValue: home + "gone → HTTP 410" }],
    });
    expect(result(pages, "SEO-HTTP-4XX-INTERNAL", "unknown")).toBeDefined();
    expect(result(pages, "SEO-HTTP-4XX-INTERNAL", "passed")).toBeDefined();
  });

  it("detects redirect chains and loops without treating terminal entries as duplicates", () => {
    const pages = [
      page("/last", "", "", { redirectChain: ["/old", "/a", "/b", "/last"] }),
      page("/loop", "", "", { redirectChain: ["/loop", "/a", "/loop"], status: 302 }),
      page("/single", "", "", { redirectChain: ["/old-single", "/single"] }),
    ];
    expect(result(pages, "CRAWL-REDIRECT-CHAIN", "observed")?.affectedUrls).toEqual([home + "last"]);
    expect(result(pages, "CRAWL-LOOP", "observed")?.affectedUrls).toEqual([home + "loop"]);
    expect(result(pages, "CRAWL-LOOP", "passed")).toBeDefined();
  });

  it("groups duplicate Arabic metadata while excluding aliases, noindex pages and translations", () => {
    const markup = '<title>دَلِيلُ التَّسَوُّق</title><meta name="description" content="معلومات مُفِيدَة">';
    const simple = '<title>دليل  التسوق</title><meta name="description" content="معلومات مفيدة">';
    const pages = [
      page("/ar", markup), page("/ar-2", simple), page("/alias", simple + '<link rel="canonical" href="/ar">'),
      page("/private", simple + '<meta name="robots" content="noindex">'), page("/en", simple), page("/fresh"),
    ];
    pages[0].html = pages[0].html.replace('lang="en"', 'lang="ar"');
    for (const index of [1, 2, 3]) pages[index].html = pages[index].html.replace('lang="en"', 'lang="ar-SA"');
    for (const rule of ["SEO-TITLE-DUPLICATE", "SEO-DESCRIPTION-DUPLICATE"]) {
      expect(result(pages, rule, "observed")).toMatchObject({
        affectedUrls: [home + "ar", home + "ar-2"],
        eligibleUrls: rule === "SEO-TITLE-DUPLICATE" ? [home + "ar", home + "ar-2", home + "en", home + "fresh"] : [home + "ar", home + "ar-2", home + "en"],
      });
    }
  });

  it("checks hreflang syntax, self links, sampled reciprocals and cross-language canonicals", () => {
    const pages = [
      page("/ar", '<link rel="alternate" hreflang="ar" href="https://example.test/ar"><link rel="alternate" hreflang="en" href="https://example.test/en"><link rel="alternate" hreflang="ar_SA" href="/bad"><link rel="alternate" hreflang="fr" href="https://example.test/unseen">'),
      page("/en"),
      page("/other-ar", '<link rel="canonical" href="/en"><link rel="alternate" hreflang="en" href="https://example.test/en">'),
    ];
    for (const index of [0, 2]) pages[index].html = pages[index].html.replace('lang="en"', 'lang="ar"');
    expect(result(pages, "AR-DIR-MISMATCH", "needs_review")?.affectedUrls).toEqual([home + "ar", home + "other-ar"]);
    expect(result(pages, "AR-HREFLANG-INVALID", "observed")?.affectedUrls).toEqual([home + "ar"]);
    expect(result(pages, "AR-HREFLANG-RECIPROCAL-MISSING", "needs_review")?.affectedUrls).toEqual([home + "ar", home + "other-ar"]);
    expect(result(pages, "AR-HREFLANG-RECIPROCAL-MISSING", "unknown")).toBeDefined();
    expect(result(pages, "AR-HREFLANG-SELF-REFERENCE-MISSING", "needs_review")?.affectedUrls).toEqual([home + "other-ar"]);
    expect(result(pages, "AR-CANONICAL-CROSS-LANGUAGE", "needs_review")?.affectedUrls).toEqual([home + "other-ar"]);
  });

  it("supports absent HTML, avoids treating decorative alt as missing, and emits notices for optional metadata", () => {
    const pages = [
      page("/", "", '<img src="/decorative.png" alt=""><img src="/main.png"><a href="/next">انقر هنا</a>'),
      page("/empty", "", "", { html: "" }),
    ];
    expect(result(pages, "SEO-ALT-MISSING-IMAGE", "observed")?.evidence).toHaveLength(1);
    expect(result(pages, "SEO-INTERNAL-LINK-ANCHOR-VAGUE", "needs_review")).toBeDefined();
    expect(result(pages, "SEO-OPEN-GRAPH-MISSING", "observed")?.severity).toBe("notice");
    expect(result(pages, "SEO-TITLE-MISSING", "observed")?.eligibleUrls).toEqual([home]);
    expect(result(pages, "SEO-TITLE-MISSING", "unknown")).toBeDefined();
    expect(auditV2Technical([])).toEqual([]);
  });
});

describe("Audit v2 rendering and crawl edge cases", () => {
  it("reports metadata supplied only after rendering without repeating the document text", () => {
    const pages = [page("/", "<title>Rendered content</title>", "<h1>Rendered heading</h1>", { originalHtml: "<div>Loading</div>" })];
    const change = result(pages, "SEO-JS-METADATA-CHANGE", "observed");
    expect(change?.severity).toBe("notice");
    expect(change?.evidence.map(item => item.selector)).toEqual(["head title", "h1"]);
    expect(JSON.stringify(change)).not.toContain("Rendered content");
  });

  it("keeps redirect evidence when a second trace reaches an already sampled final URL", () => {
    const pages = [page("/final", "", "", { redirectChain: [] }), page("/final", "", "", { redirectChain: ["/old", "/step", "/step-2"] })];
    expect(result(pages, "CRAWL-REDIRECT-CHAIN", "observed")?.affectedUrls).toEqual([home + "final"]);
    expect(result(pages, "CRAWL-REDIRECT-CHAIN", "passed")).toBeUndefined();
  });

  it("treats an error-looking HTTP 200 page as a candidate and keeps actual 404s out of that check", () => {
    const pages = [page("/", "<title>Page not found</title>", "<h1>404 Not Found</h1>"),
      page("/not-found", "<title>Page not found</title>", "", { status: 404 }),
      page("/guide", "<title>Understanding 404 Not Found responses</title>")];
    expect(result(pages, "SEO-HTTP-SOFT-404-CANDIDATE", "needs_review")?.affectedUrls).toEqual([home]);
  });

  it("uses noindex and redirect aliases without mutating or fetching user pages", () => {
    const pages = [
      page("/", '<meta name="robots" content="noindex">', '<a href="/old">Read the page</a>'),
      page("/gone", "", "", { status: 404, redirectChain: ["/old"] }),
    ];
    const original = structuredClone(pages);
    expect(result(pages, "SEO-INDEX-IMPORTANT-NOINDEX", "needs_review")).toMatchObject({ affectedUrls: [home], severity: "high" });
    expect(result(pages, "SEO-HTTP-4XX-INTERNAL", "observed")?.evidence[0].observedValue).toBe(home + "old → HTTP 404");
    expect(pages).toEqual(original);
  });
});

describe("Audit v2 crawl variants", () => {
  it("reports parameter duplicates only when a crawled clean canonical supports the association", () => {
    const head = '<title>Inventory</title><link rel="canonical" href="/shop">';
    const pages = [page("/shop", head), page("/shop?ref=partner", head),
      page("/shop?color=blue", '<link rel="canonical" href="/shop?color=blue"><title>Blue inventory</title>'),
      page("/other?ref=partner", '<link rel="canonical" href="/other">')];
    const duplicate = result(pages, "CRAWL-PARAMETER-DUPLICATES", "needs_review");
    expect(duplicate?.affectedUrls).toEqual([home + "shop?ref=partner"]);
    expect(duplicate?.evidence).toEqual([expect.objectContaining({ url: home + "shop" })]);
    expect(JSON.stringify(duplicate?.evidence)).not.toContain("partner");
    expect(result(pages, "CRAWL-PARAMETER-DUPLICATES", "unknown")).toBeDefined();
  });

  it("accepts reciprocal Arabic and English HTML alternates, including x-default", () => {
    const head = '<link rel="alternate" hreflang="ar-SA" href="https://example.test/ar"><link rel="alternate" hreflang="en" href="https://example.test/en"><link rel="alternate" hreflang="x-default" href="https://example.test/en">';
    const pages = [page("/ar", head), page("/en", head)];
    pages[0].html = pages[0].html.replace('lang="en"', 'lang="ar-SA" dir="rtl"');
    for (const rule of ["AR-HREFLANG-INVALID", "AR-HREFLANG-SELF-REFERENCE-MISSING", "AR-HREFLANG-RECIPROCAL-MISSING"]) {
      expect(result(pages, rule, "passed")?.eligibleUrls).toEqual([home + "ar", home + "en"]);
      expect(result(pages, rule, "needs_review")).toBeUndefined();
    }
  });

  it("does not ask noindexed pages to declare a canonical but still checks indexable and conflicting pages", () => {
    const pages = [
      page("/"),
      page("/notice", '<meta name="robots" content="noindex, follow">'),
      page("/header", "<title>Private</title>", "<h1>Private</h1>", {robotsHeader:"googlebot: noindex"}),
      page("/conflict", '<meta name="robots" content="index, noindex">'),
      page("/bad-target", '<link rel="canonical" href="/notice">'),
    ];
    expect(result(pages,"SEO-CANONICAL-MISSING","observed")?.affectedUrls).toEqual([home,home+"conflict"]);
    expect(result(pages,"SEO-CANONICAL-MISSING","not_applicable")?.evidence.map(e=>e.url)).toEqual([home+"header",home+"notice"]);
    expect(result(pages,"SEO-CANONICAL-INVALID-TARGET","observed")?.affectedUrls).toEqual([home+"bad-target"]);
    expect(result(pages,"SEO-ROBOTS-CONFLICT","observed")?.affectedUrls).toEqual([home+"conflict"]);
  });

  it("shows absent canonicals as an informational finding", () => {
    expect(result([page("/")], "SEO-CANONICAL-MISSING", "observed")?.severity).toBe("notice");
  });
});

it("keeps sampled technical evidence and the v1 baseline in the assembled shadow report", () => {
  const capture = createAuditV2Capture("shadow");
  const html = page("/", '<link rel="canonical" href="/">').html;
  capture.record({ url: home, status: 200, html, originalHtml: html, redirectChain: [] });
  const at = "2026-12-06T00:00:00Z";
  const audit: Audit = {
    id: "fixture", name: "Fixture", url: home, status: "completed", createdAt: at,
    config: { url: home, country: "United States", language: "English", device: "Desktop", maxPages: 20, keywords: [], authorized: true },
    pages: [{ url: home, status: 200, indexable: true, title: "", description: "", h1: ["Home"], canonical: home, words: 1, issues: 1, schema: [] }],
    findings: [], score: 92, scores: [{ category: "SEO", value: 92, note: "v1" }], events: [],
  };
  const report = buildAuditV2Report(audit, capture.pages, auditV2Technical(capture.pages), at, { mode: capture.mode });
  expect(report).toMatchObject({
    auditVersion: "2", baseline: { score: 92 }, overall: { score: null, state: "insufficient" },
  });
  expect(report.categories).toContainEqual(expect.objectContaining({ category: "on_page", state: "provisional" }));
  expect(report.checks).toContainEqual(expect.objectContaining({
    ruleId: "SEO-TITLE-MISSING", status: "observed", affectedUrls: [home],
    evidence: [expect.objectContaining({ url: home, observedValue: "Absent" })],
  }));
});
