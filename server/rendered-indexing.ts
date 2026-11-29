import { load } from "cheerio";
import type { Finding } from "../lib/types.ts";

export function renderedIndexingChanges(url: string, html: string, renderedHtml: string): Finding[] {
  const raw = load(html);
  const rendered = load(renderedHtml);
  const snapshots = [raw, rendered].map($ => {
    const robots = $('head meta[name="robots" i], head meta[name="googlebot" i]').toArray()
      .flatMap(meta => ($(meta).attr("content") ?? "").toLowerCase().split(",").map(token => token.trim()));
    const canonical = $('head link[rel~="canonical" i]').first().attr("href")?.trim();
    let resolvedCanonical = canonical ?? "";
    if (canonical && URL.canParse(canonical, url)) {
      const target = new URL(canonical, url);
      target.hash = "";
      resolvedCanonical = target.href;
    }
    return { noindex: robots.includes("noindex") || robots.includes("none"), canonical: resolvedCanonical };
  });
  const [served, browser] = snapshots;
  const findings: Finding[] = [];
  function record(rule: string, title: string, evidence: string, recommendation: string, severity: Finding["severity"]) {
    findings.push({ id: crypto.randomUUID(), rule, title, pages: [url], category: "SEO", severity,
      evidence, recommendation, kind: "Observed", effort: "Review required" });
  }
  if (served.noindex !== browser.noindex) {
    record("SEO-JS-ROBOTS-CHANGE", "JavaScript changes the HTML noindex signal",
      `Fetched HTML noindex: ${served.noindex}; rendered HTML noindex: ${browser.noindex}.`,
      "Serve the intended robots meta directive in the initial HTML and keep it consistent during hydration. Check the live URL in Search Console after deploying.", "High");
  }
  if (served.canonical !== browser.canonical) {
    record("SEO-JS-CANONICAL-CHANGE", "Canonical changes after JavaScript runs",
      `Fetched HTML: ${served.canonical.slice(0, 550) || "(absent)"}\nRendered HTML: ${browser.canonical.slice(0, 550) || "(absent)"}`,
      "Serve the intended canonical in the initial document head and ensure hydration preserves the same target.", "Medium");
  }
  return findings;
}
