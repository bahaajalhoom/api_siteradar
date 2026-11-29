import type { Audit } from "./types.ts";

type Coverage = NonNullable<Audit["crawlCoverage"]>;
type Skip = NonNullable<Coverage["skipped"]>[number]["reason"];

export function createCrawlLedger() {
  let inventoryLimited = false;
  const urls = new Map<string, "pending" | "checked" | Skip>();
  return {
    discover(url: string) {
      if (!urls.has(url)) urls.set(url, "pending");
    },
    hasPending() { return [...urls.values()].some(value => value === "pending"); },
    markInventoryLimited() { inventoryLimited = true; },
    size() { return urls.size; },
    has(url: string) {
      return urls.has(url);
    },
    set(url: string, disposition: "checked" | Skip) {
      if (urls.has(url)) urls.set(url, disposition);
    },
    report(end: Coverage["end"], limitedDepth: boolean) {
      const bins = new Map<Skip, { reason: Skip; count: number; examples: string[] }>();
      let checked = 0;
      for (const [url, disposition] of urls) {
        if (disposition === "checked") { checked++; continue; }
        const reason = disposition === "pending"
          ? end === "exhausted" ? limitedDepth ? "depth" : "request_failed" : end
          : disposition;
        const bucket = bins.get(reason) ?? { reason, count: 0, examples: [] };
        bucket.count++;
        if (bucket.examples.length < 30) bucket.examples.push(url);
        bins.set(reason, bucket);
      }
      return { discovered: urls.size, checked, skipped: [...bins.values()], ...(inventoryLimited ? { inventoryLimited } : {}) };
    },
  };
}
