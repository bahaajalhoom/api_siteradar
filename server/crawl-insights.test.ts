import { describe, expect, it } from "vitest";
import { collectCrawlInsights, collectSitemapPages, sitemapPageUrls } from "./crawl-insights.ts";
import { analyzeHtml } from "./checks.ts";

const origin = "https://example.test";
const url = (path: string) => origin + path;

describe("crawl observations", () => {
  it("uses only same-origin page entries, with a cap", () => {
    const xml = `<urlset><url><loc>${url("/a")}</loc></url><url><loc>https://external.test/a</loc></url><url><loc>${url("/b?x=1")}</loc></url><url><loc>${url("/c")}</loc></url></urlset>`;
    expect(sitemapPageUrls(xml, origin, 10)).toEqual([url("/a"), url("/c")]);
    expect(sitemapPageUrls(xml, origin, 1)).toEqual([url("/a")]);
    expect(sitemapPageUrls(xml.replace(/urlset/g, "sitemapindex"), origin, 10)).toEqual([]);
  });

  it("resolves bounded same-origin sitemap indexes and deduplicates child reads", async () => {
    const index = (paths: string[]) => `<sitemapindex>${paths.map(path => `<sitemap><loc>${path}</loc></sitemap>`).join("")}</sitemapindex>`;
    const reads: string[] = [];
    const roots = [{ url: url("/sitemap.xml"), content: index([url("/nested.xml"), url("/nested.xml"), "https://elsewhere.test/a.xml"]) }];
    const pages = await collectSitemapPages(roots, origin, 10, async child => {
      reads.push(child);
      return child.endsWith("nested.xml")
        ? index([url("/leaf.xml"), url("/sitemap.xml")])
        : `<urlset><url><loc>${url("/article")}</loc></url></urlset>`;
    });
    expect(reads).toEqual([url("/nested.xml"), url("/leaf.xml")]);
    expect([...pages]).toEqual([url("/article")]);
  });

  it("reports missing destinations, redirect chains, duplicate text and sitemap candidates from observations", () => {
    const crawl = collectCrawlInsights(url("/"), new Set([url("/linked"), url("/standalone"), url("/unfetched")]));
    const content = "محتوى عربي مفيد ومتطابق بين صفحتين للنظر في الدمج. ".repeat(8);
    const snapshot = (path: string, links: string[] = []) => ({
      url: url(path), links, indexable: true,
      contentFingerprint: analyzeHtml(`<main><p>${content}</p></main>`, url(path), 200).contentFingerprint,
    });
    expect(crawl.recordPage(snapshot("/", ["/gone", "/gone#second", "/linked", "/redirect", "#top", "https://external.test/"])))
      .toEqual({ internal: 3, external: 1 });
    crawl.recordPage(snapshot("/linked"));
    crawl.recordPage(snapshot("/standalone", ["/standalone#heading"]));
    crawl.recordResponse(url("/gone"), { url: url("/gone"), status: 410 });
    crawl.recordResponse(url("/redirect"), { url: url("/linked"), status: 200, redirectChain: [url("/redirect"), url("/intermediate")] });
    const findings = crawl.findings();
    expect(findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "CRAWL-LINK-001", pages: [url("/")] }),
      expect.objectContaining({ rule: "CRAWL-REDIRECT-001", evidence: [url("/redirect"), url("/intermediate"), url("/linked")].join(" → ") }),
      expect.objectContaining({ rule: "CRAWL-DUPLICATE-001", pages: [url("/"), url("/linked"), url("/standalone")] }),
      expect.objectContaining({ rule: "CRAWL-ORPHAN-001", pages: [url("/standalone")], kind: "Needs review" }),
    ]));
    expect(findings).toHaveLength(4);
  });
});
