import { expect, it } from "vitest";
import { analyzeHtml } from "./checks.ts";
import { collectCrawlStructure } from "./crawl-structure.ts";

const root = "https://example.test/";
function observation(url: string, canonical = "", indexable = true) {
  return { url, status: 200, title: "Shared title", description: "Shared description", canonical, indexable };
}

it("reports linked depth, observed inbound counts, canonical failures, and duplicate metadata", () => {
  const crawl = collectCrawlStructure(root);
  const second = new URL("second", root).href;
  const third = new URL("third", root).href;
  const missing = new URL("missing", root).href;
  crawl.recordResponse(new URL("alias", root).href, { url: second, status: 200 });
  crawl.recordResponse(missing, { url: missing, status: 410 });
  crawl.recordPage(observation(root), ["/alias", "/second"]);
  crawl.recordPage(observation(second, "/missing"), ["/third"], [{ rel: "next", href: "/missing" }]);
  crawl.recordPage(observation(third, "", false), ["/"]);
  const result = crawl.finish();
  expect(result.linksFor(second)).toEqual({ depth: 1, inbound: 1 });
  expect(result.linksFor(third)).toEqual({ depth: 2, inbound: 1 });
  expect(result.findings.map(({ rule, pages }) => [rule, pages])).toEqual([
    ["CRAWL-DUPLICATE-TITLE", [root, second]],
    ["CRAWL-DUPLICATE-DESCRIPTION", [root, second]],
    ["CRAWL-PAGINATION-MISSING", [second]],
    ["CRAWL-CANONICAL-MISSING", [second]],
  ]);
});

it("uses generic and Googlebot header directives without applying another crawler's rule", () => {
  expect(analyzeHtml("<title>Page</title>", root, 200, "googlebot: noindex").page.indexable).toBe(false);
  expect(analyzeHtml("<title>Page</title>", root, 200, "bingbot: noarchive, noindex").page.indexable).toBe(true);
  expect(analyzeHtml('<meta name="robots" content="none">', root, 200).page.indexable).toBe(false);
});

it("resolves shortest recorded depth across thousands of pages without counting aliases twice", () => {
  const crawl = collectCrawlStructure(root);
  const total = 5000;
  const getUrl = (i: number) => new URL(`arabic/${i}`, root).href;
  for (let i = 0; i < total; i++) {
    const url = i === 0 ? root : getUrl(i);
    const children = [i * 2 + 1, i * 2 + 2].filter(j => j < total).map(getUrl);
    crawl.recordPage({ ...observation(url), title: `صفحة ${i}`, description: `وصف الصفحة ${i}` }, [...children, ...children]);
  }
  const result = crawl.finish();
  expect(result.linksFor(getUrl(total - 1))).toEqual({ depth: 12, inbound: 1 });
  expect(result.limited).toBe(false);
  expect(result.findings).toEqual([]);
});
