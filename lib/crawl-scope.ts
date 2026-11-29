export const maxImportedUrls = 200;
export const maxCrawlDepth = 100;
export const maxUrlImportBytes = 256 * 1024;
export const maxCrawlPages = 10_000;
export const defaultCrawlSeconds = 300;
export const defaultLighthousePages = 25;
export const defaultLighthouseSeconds = 240;

export function normalizeScanUrl(value: string, origin: string) {
  const input = value.trim();
  if (!input || !URL.canParse(input, origin)) return null;
  const url = new URL(input, origin);
  url.hash = "";
  if (url.origin !== origin || url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
  return url.href.length <= 2048 ? url.href : null;
}

export function parseScanUrlList(input: string, origin: string) {
  const result = new Set<string>();
  for (const raw of input.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const quoted = /^"((?:[^"]|"")*)"(?:,|$)/.exec(line);
    const field = quoted ? quoted[1].replaceAll('""', '"') : line.split(",", 1)[0].trim();
    if (/^(url|address|page url)$/i.test(field)) continue;
    const url = normalizeScanUrl(field, origin);
    if (!url) throw new Error("Use only HTTPS URLs from this project.");
    result.add(url);
    if (result.size > maxImportedUrls) throw new Error("Import up to 200 URLs per targeted scan.");
  }
  return [...result];
}
