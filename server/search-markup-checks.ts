import type { CheerioAPI } from "cheerio";
import type { Finding } from "../lib/types.ts";

type Add = (
  rule: string,
  title: string,
  category: Finding["category"],
  severity: Finding["severity"],
  evidence: string,
  recommendation: string,
  kind?: Finding["kind"],
) => void;

export function checkSearchMarkup($: CheerioAPI, url: string, add: Add) {
  const canonicalTargets = $('head link[rel~="canonical" i]').toArray().flatMap(link => {
    const href = $(link).attr("href")?.trim();
    if (!href) return [];
    try {
      const target = new URL(href, url);
      if (!["http:", "https:"].includes(target.protocol)) return [];
      target.hash = "";
      return [target.href];
    } catch {
      return [];
    }
  });
  const distinctTargets = [...new Set(canonicalTargets)];
  if (distinctTargets.length > 1) {
    add("SEO-CAN-CONFLICT", "Page declares conflicting canonical URLs", "SEO", "High",
      distinctTargets.join("\n"),
      "Publish one preferred canonical URL in the document head and align it with internal links and the sitemap.");
  }

  for (const crawler of ["robots", "googlebot", "bingbot"]) {
    const content = $(`meta[name="${crawler}" i]`).toArray().map(tag => $(tag).attr("content") ?? "");
    const directives = new Set(content.flatMap(value => value.toLowerCase().split(",").map(token => token.trim())));
    const conflicts = [["index", "noindex"], ["follow", "nofollow"]].filter(([allow, deny]) =>
      (directives.has(allow) || directives.has("all")) && (directives.has(deny) || directives.has("none")));
    if (conflicts.length) {
      add(`SEO-ROBOTS-CONFLICT-${crawler.toUpperCase()}`, "Robots meta directives conflict", "SEO", "Medium",
        `${crawler}: ${content.join(" | ")}`,
        "Confirm the intended indexing and link-following policy and remove contradictory directives for this crawler.");
    }
  }
}

export function checkSchemaConflicts(nodes: unknown[], add: Add) {
  const definitions = new Map<string, Set<string>>();
  for (const node of nodes) {
    if (!node || typeof node !== "object" || !("@id" in node) || typeof node["@id"] !== "string" ||
        !node["@id"].trim() || !("name" in node) || typeof node.name !== "string" || !node.name.trim()) continue;
    const names = definitions.get(node["@id"]) ?? new Set<string>();
    names.add(node.name.normalize("NFC").trim().replace(/\s+/g, " "));
    definitions.set(node["@id"], names);
  }
  const conflictingNames = [...definitions].filter(([, names]) => names.size > 1);
  if (conflictingNames.length) {
    add("GEO-SCHEMA-ID-NAME", "A structured entity ID has conflicting names", "GEO readiness", "Medium",
      conflictingNames.map(([id, names]) => `${id} → ${[...names].join(" | ")}`).join("\n"),
      "Review the JSON-LD blocks for this page. Reuse a stable ID for the same entity, use separate IDs for different entities, and use language-tagged values or alternateName for intentional variants.",
      "Needs review");
  }
}
