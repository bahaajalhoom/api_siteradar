import { expect, it } from "vitest";
import { renderedIndexingChanges } from "./rendered-indexing.ts";

it("reports changed canonical and noindex with the affected rendered URL", () => {
  const url = "https://example.test/ar";
  const results = renderedIndexingChanges(url,
    '<head><link rel="canonical" href="/ar"><meta name="robots" content="none"></head>',
    '<head><link rel="canonical" href="/en"><meta name="robots" content="index"></head>');
  expect(results.map(row => [row.rule, row.pages[0]])).toEqual([
    ["SEO-JS-ROBOTS-CHANGE", url], ["SEO-JS-CANONICAL-CHANGE", url],
  ]);
  expect(renderedIndexingChanges(url,
    '<head><link rel="canonical" href="/ar"></head>',
    '<head><link rel="canonical" href="https://example.test/ar#main"></head>')).toEqual([]);
});
