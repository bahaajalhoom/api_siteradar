import type { AuditPage, Finding } from "../lib/types.ts";

type Page = Pick<AuditPage, "url" | "status" | "title" | "description" | "canonical" | "indexable">;
type PaginationLink = { rel: string; href: string };
const edgeLimit = 250_000;

export function collectCrawlStructure(start: string) {
  const origin = new URL(start).origin;
  const records = new Map<string, { page: Page; links: Set<string>; pagination: PaginationLink[] }>();
  const responses = new Map<string, { url: string; status: number }>();
  let edges = 0;
  let limited = false;
  const resolveLocal = (raw: string, base: string) => {
    if (!raw.trim() || !URL.canParse(raw, base)) return;
    const url = new URL(raw, base);
    url.hash = "";
    if (url.origin === origin && !url.username && !url.password) return url.href;
  };

  function recordResponse(target: string, response: { url: string; status: number }) {
    responses.set(target, response);
    responses.set(response.url, response);
  }

  function recordPage(page: Page, links: string[], pagination: PaginationLink[] = []) {
    if (records.has(page.url)) return;
    const internal = new Set<string>();
    for (const raw of links) {
      const target = resolveLocal(raw, page.url);
      if (!target || target === page.url || internal.has(target)) continue;
      if (edges >= edgeLimit) { limited = true; break; }
      internal.add(target);
      edges++;
    }
    records.set(page.url, { page, links: internal, pagination: pagination.slice(0, 20) });
  }

  function finish() {
    const resolveRedirect = (url: string) => responses.get(url)?.url ?? url;
    const inbound = new Map<string, number>();
    const outgoing = new Map<string, Set<string>>();
    for (const [source, { links }] of records) {
      const observed = new Set([...links].map(resolveRedirect).filter(url => url !== source && records.has(url)));
      outgoing.set(source, observed);
      for (const url of observed) inbound.set(url, (inbound.get(url) ?? 0) + 1);
    }

    const root = resolveRedirect(start);
    const depth = new Map<string, number>();
    const queue = records.has(root) ? [root] : [];
    if (queue.length) depth.set(root, 0);
    for (const source of queue) {
      const nextDepth = (depth.get(source) ?? 0) + 1;
      for (const target of outgoing.get(source) ?? []) {
        if (depth.has(target)) continue;
        depth.set(target, nextDepth);
        queue.push(target);
      }
    }

    const findings: Finding[] = [];
    function add(rule: string, title: string, pages: string[], evidence: string, recommendation: string,
                 kind: Finding["kind"] = "Needs review", severity: Finding["severity"] = "Low") {
      findings.push({ id: crypto.randomUUID(), rule, title, pages, evidence, recommendation,
        kind, severity, category: "SEO", effort: "Review required" });
    }
    for (const field of ["title", "description"] as const) {
      const groups = new Map<string, { text: string; pages: string[] }>();
      for (const { page } of records.values()) {
        if (!page.indexable) continue;
        const text = page[field].normalize("NFC").replace(/\s+/g, " ").trim();
        if (!text) continue;
        const key = text.toLowerCase();
        const group = groups.get(key) ?? { text, pages: [] };
        group.pages.push(page.url);
        groups.set(key, group);
      }
      const label = field === "title" ? "title" : "meta description";
      for (const { text, pages } of groups.values()) {
        if (pages.length < 2) continue;
        add(field === "title" ? "CRAWL-DUPLICATE-TITLE" : "CRAWL-DUPLICATE-DESCRIPTION",
          `Indexable pages use the same ${label}`, pages,
          `${pages.length} fetched URLs share this ${label}: ${text.slice(0, 300)}`,
          `Choose a distinct ${label} for each page that serves a different search intent. Review canonicalization for genuine duplicates.`);
      }
    }

    for (const { page, pagination } of records.values()) {
      if (page.status < 200 || page.status >= 300) continue;
      for (const { rel, href } of pagination) {
        const target = resolveLocal(href, page.url);
        if (!target || target === page.url) {
          add("CRAWL-PAGINATION-TARGET", "Pagination link points outside the series or back to itself", [page.url],
            `rel="${rel}" href="${href.slice(0, 350)}"`, "Check that the pagination link points to a different valid page of the same series.");
          continue;
        }
        const status = responses.get(target)?.status;
        if (status === 404 || status === 410) {
          add("CRAWL-PAGINATION-MISSING", "Pagination link points to a missing page", [page.url],
            `${rel} ${target} → HTTP ${status}`, "Point pagination to the expected working page in this series.", "Observed", "Medium");
        }
      }
    }

    for (const { page } of records.values()) {
      if (!page.indexable || !page.canonical) continue;
      const target = resolveLocal(page.canonical, page.url);
      if (!target || target === page.url) continue;
      const response = responses.get(target);
      if (!response) continue;
      if ([404, 410].includes(response.status)) {
        add("CRAWL-CANONICAL-MISSING", "Canonical target returned a missing-page response", [page.url],
          `${target} → HTTP ${response.status}`, "Point the canonical to the intended successful, indexable URL.", "Observed", "High");
      } else if (records.get(response.url)?.page.indexable === false && response.status >= 200 && response.status < 300) {
        add("CRAWL-CANONICAL-NOINDEX", "Canonical target carries a noindex directive", [page.url],
          `${target} resolves to a page marked noindex.`, "Align canonicalization and indexing directives with the intended indexable URL.");
      } else if (response.url !== target) {
        add("CRAWL-CANONICAL-REDIRECT", "Canonical target redirects", [page.url],
          `${target} → ${response.url}`, "Declare the intended final canonical URL directly.", "Observed", "Medium");
      }
    }

    return { findings, limited, linksFor: (url: string) => ({ inbound: inbound.get(url) ?? 0, depth: depth.get(url) ?? null }) };
  }

  return { recordResponse, recordPage, finish };
}
