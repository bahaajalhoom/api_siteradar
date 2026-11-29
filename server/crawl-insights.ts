import { load } from "cheerio";
import type { Finding } from "../lib/types.ts";

function webLink(value: string, base?: string) {
  if (!value.trim() || !URL.canParse(value, base)) return null;
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  url.hash = "";
  return url;
}

function parseSitemap(body: string, origin: string, selector: string, limit: number) {
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) return [];
  const $ = load(body, { xml: true });
  const urls = new Set<string>();
  $(selector).each((_, loc) => {
    if (urls.size >= limit) return false;
    const url = webLink($(loc).text().trim());
    if (url?.origin === origin && !url.search) urls.add(url.href);
  });
  return [...urls];
}

export function sitemapPageUrls(body: string, origin: string, limit: number) {
  return parseSitemap(body, origin, "urlset > url > loc", limit);
}

export async function collectSitemapPages(
  roots: { url: string; content: string }[],
  origin: string,
  limit: number,
  readChild: (url: string) => Promise<string | null>,
) {
  const pages = new Set<string>();
  const seen = new Set(roots.map(root => root.url));
  const queue = roots.map(root => ({ content: root.content, depth: 0 }));
  const maxChildSitemaps = 24;
  let children = 0;
  for (const sitemap of queue) {
    for (const url of sitemapPageUrls(sitemap.content, origin, limit)) {
      if (pages.size >= limit) return pages;
      pages.add(url);
    }
    if (sitemap.depth >= 2 || children >= maxChildSitemaps || pages.size >= limit) continue;
    for (const child of parseSitemap(sitemap.content, origin, "sitemapindex > sitemap > loc", 50)) {
      if (children >= maxChildSitemaps) break;
      if (seen.has(child)) continue;
      seen.add(child);
      children++;
      const content = await readChild(child);
      if (content) queue.push({ content, depth: sitemap.depth + 1 });
    }
  }
  return pages;
}

type PageObservation = { url: string; links: string[]; contentFingerprint: string | null; arabicFingerprint?: string | null; indexable: boolean };
type ResponseObservation = { url: string; status: number; redirectChain?: string[] };

export function collectCrawlInsights(start: string, sitemap = new Set<string>()) {
  const root = webLink(start)!;
  const inbound = new Map<string, Set<string>>();
  const broken = new Map<string, number>();
  const duplicateGroups = new Map<string, Set<string>>();
  const arabicGroups = new Map<string, Map<string, string>>();
  const sitemapPages = new Set<string>();
  const redirects = new Map<string, string[]>();
  const redirectedSitemapPages = new Map<string, Set<string>>();
  const linkedSitemapPages = new Set<string>();

  function recordResponse(target: string, response: ResponseObservation) {
    if (response.status === 404 || response.status === 410) {
      broken.set(target, response.status);
      broken.set(response.url, response.status);
    }
    if (response.redirectChain && response.redirectChain.length >= 2)
      redirects.set(target, [...response.redirectChain, response.url]);
    if (target !== response.url && sitemap.has(response.url)) {
      const aliases = redirectedSitemapPages.get(response.url) ?? new Set<string>();
      aliases.add(target);
      redirectedSitemapPages.set(response.url, aliases);
    }
  }

  function recordPage(page: PageObservation) {
    const internal = new Set<string>();
    const external = new Set<string>();
    const source = webLink(page.url)!.href;
    for (const raw of page.links) {
      if (raw.trim().startsWith("#")) continue;
      const link = webLink(raw, page.url);
      if (!link) continue;
      if (link.origin !== root.origin) {
        external.add(link.href);
        continue;
      }
      internal.add(link.href);
      if (link.href === source) continue;
      if (sitemap.has(link.href)) linkedSitemapPages.add(link.href);
      if (!inbound.has(link.href) && inbound.size < 30000) inbound.set(link.href, new Set());
      const sources = inbound.get(link.href);
      if (sources && sources.size < 8) sources.add(source);
    }

    if (page.indexable) {
      if (sitemap.has(source) && source !== root.href && source !== root.origin + "/") sitemapPages.add(source);
      if (page.contentFingerprint) {
        const pages = duplicateGroups.get(page.contentFingerprint) ?? new Set<string>();
        pages.add(source);
        duplicateGroups.set(page.contentFingerprint, pages);
        if (page.arabicFingerprint) {
          const matches = arabicGroups.get(page.arabicFingerprint) ?? new Map<string, string>();
          matches.set(source, page.contentFingerprint);
          arabicGroups.set(page.arabicFingerprint, matches);
        }
      }
    }
    return { internal: internal.size, external: external.size };
  }

  function findings(): Finding[] {
    const findings: Finding[] = [];
    const add = (rule: string, title: string, category: Finding["category"], severity: Finding["severity"],
      pages: Iterable<string>, evidence: string, recommendation: string, kind: Finding["kind"] = "Observed") => {
      findings.push({ id: crypto.randomUUID(), rule, title, category, severity, pages: [...new Set(pages)],
        evidence: evidence.slice(0, 1500), recommendation, kind, effort: "15–45 min" });
    };
    for (const [url, status] of broken) {
      const pages = inbound.get(url);
      if (pages?.size)
        add("CRAWL-LINK-001", "Internal links lead to a missing page", "Technical", "Medium", pages,
          `${url} returned HTTP ${status}.`, "Update or remove the internal links, or restore the intended destination.");
    }
    for (const [url, chain] of redirects)
      add("CRAWL-REDIRECT-001", "A crawled URL uses a redirect chain", "Technical", "Low",
        inbound.get(url) ?? [url], chain.join(" → "), "Point internal links directly to the final URL and review intermediate redirects.");
    for (const urls of duplicateGroups.values()) {
      if (urls.size < 2) continue;
      add("CRAWL-DUPLICATE-001", "Pages have identical main text", "SEO", "Low", urls,
        `${urls.size} distinct URLs share the same normalized main text. ${[...urls].slice(0, 4).join(" · ")}`,
        "Review whether these pages serve separate purposes. Consolidate duplicates or declare the preferred canonical page when appropriate.", "Needs review");
    }
    for (const pages of arabicGroups.values()) {
      if (new Set(pages.values()).size < 2) continue;
      add("AR-CRAWL-DUPLICATE-001", "Arabic pages match after removing diacritics and elongation", "SEO", "Low", pages.keys(),
        `${pages.size} URLs share the same Arabic-normalized main text. ${[...pages.keys()].slice(0, 4).join(" · ")}`,
        "Review whether these Arabic URLs are deliberately separate. Retain required versions and consolidate or canonicalize redundant versions where appropriate.", "Needs review");
    }
    for (const url of sitemapPages) {
      if (linkedSitemapPages.has(url) || [...(redirectedSitemapPages.get(url) ?? [])].some(alias => inbound.has(alias))) continue;
      add("CRAWL-ORPHAN-001", "Sitemap page has no observed inbound link", "SEO", "Low", [url],
        `${url} is listed in the sitemap and was fetched successfully. No link to it was found in the collected internal link sample.`,
        "Check site navigation and add a relevant internal link if this page should be discoverable.", "Needs review");
    }
    return findings;
  }

  return { recordPage, recordResponse, findings, missingResponses: () => new Map(broken) };
}
