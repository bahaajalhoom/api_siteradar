import { expect, it } from "vitest";
import { auditV2Discovery } from "./audit-v2-discovery.ts";

const origin = "https://example.test";
const resource = (path: string, content: string, status = 200, contentType = "text/plain") =>
  ({path, url: origin + path, content, status, available: status === 200, contentType});
const page = (path: string, status: number, indexable: boolean) => ({
  url: origin + path, status, indexable, canonical: "", title:"", description:"", h1:[], words:0, issues:0, schema:[],
});
it("distinguishes optional files, HTML fallbacks and robots policies", () => {
  const rows = auditV2Discovery(origin, [
    resource("/robots.txt", "User-agent: Googlebot\nDisallow: /"),
    resource("/llms.txt", "", 404),
    resource("/llms-full.txt", "<html>Fallback</html>", 200, "text/html"),
  ], [page("/", 200, true)]);
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ruleId:"GEO-LLMS-TXT-OPTIONAL-MISSING",severity:"notice",status:"not_applicable"}),
    expect.objectContaining({ruleId:"GEO-LLMS-TXT-INVALID",severity:"low"}),
    expect.objectContaining({ruleId:"SEO-ROBOTS-IMPORTANT-BLOCK",scope:"url",affectedUrls:[origin+"/"]}),
  ]));
});
it("validates sitemap syntax, concrete dates, duplicates and observed target exclusions", () => {
  const xml = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.test/private</loc><lastmod>2026-02-31</lastmod></url><url><loc>https://example.test/private</loc></url><url><loc>https://other.test/</loc></url></urlset>';
  const rows = auditV2Discovery(origin, [resource("/sitemap.xml",xml)], [page("/private",200,false)]);
  expect(rows.find(row=>row.ruleId==="SEO-SITEMAP-URL-INVALID")?.evidence[0].observedValue).toMatch(/lastmod/);
  expect(rows.find(row=>row.ruleId==="SEO-SITEMAP-URL-NONINDEXABLE")?.affectedUrls).toEqual([origin+"/private"]);
  expect(auditV2Discovery(origin, [resource("/sitemap.xml","<wrong>")], []).some(row=>row.ruleId==="SEO-SITEMAP-MALFORMED")).toBe(true);
});
