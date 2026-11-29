import { describe, expect, it } from "vitest";
import { analyzeHtml } from "./checks.ts";

const url = "https://example.test/a";

describe("search markup consistency", () => {
  it("records conflicting canonical targets, crawler directives and JSON-LD entity names", () => {
    const { findings } = analyzeHtml(`<head>
      <link rel="canonical" href="/a"><link rel="canonical" href="/b">
      <meta name="googlebot" content="all"><meta name="googlebot" content="noindex">
      <script type="application/ld+json">{"@graph":[{"@id":"#author","name":"First"},{"@id":"#author","name":"Second"}]}</script>
    </head>`, url, 200);
    expect(findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "SEO-CAN-CONFLICT", evidence: "https://example.test/a\nhttps://example.test/b" }),
      expect.objectContaining({ rule: "SEO-ROBOTS-CONFLICT-GOOGLEBOT", evidence: "googlebot: all | noindex" }),
      expect.objectContaining({ rule: "GEO-SCHEMA-ID-NAME", evidence: "#author → First | Second", kind: "Needs review" }),
    ]));
  });

  it("ignores equivalent targets, crawler-specific overrides and repeated identical names", () => {
    const { findings } = analyzeHtml(`<head>
      <link rel="canonical" href="/a"><link rel="canonical" href="https://example.test/a#section">
      <meta name="robots" content="index"><meta name="googlebot" content="noindex">
      <script type="application/ld+json">[{"@id":"#a","name":"Same name"},{"@id":"#a","name":"Same  name"},{"@id":"#b","name":"Different"}]</script>
    </head>`, url, 200);
    expect(findings.some(finding => /CONFLICT|GEO-SCHEMA-ID-NAME/.test(finding.rule))).toBe(false);
  });
});
