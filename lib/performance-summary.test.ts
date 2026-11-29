import { expect, it } from "vitest";
import { summarizePerformance } from "./performance-summary.ts";
import type { PerformanceReport } from "./types.ts";

function measurement(path: string, score: number, accessibility: number) {
  const url = "https://example.test" + path;
  return { url, report: { url, score, accessibility } as PerformanceReport };
}

it("summarizes the measured sample, keeps the worst ordering and excludes failures", () => {
  const measurements = [
    measurement("/", 98, 90), measurement("/products/chair", 40, 50),
    measurement("/blog/article", 72, 82), measurement("/collections/chairs", 30, 40),
    { url: "https://example.test/failed", error: "timeout" },
  ];
  const data = summarizePerformance({ performanceCoverage: { measurements, eligible: 11, requested: 8, selected: 8 } });
  expect(data.performance).toEqual({ mean: 60, median: 56 });
  expect(data.accessibility).toEqual({ mean: 66, median: 66 });
  expect(data.eligible).toBe(11);
  expect(data.measured).toBe(4);
  expect(data.attempted).toBe(5);
  expect(data.worst[0].url.endsWith("/collections/chairs")).toBe(true);
  expect(data.groups.map(({ kind }) => kind)).toEqual(["home", "product", "article", "category"]);
});
