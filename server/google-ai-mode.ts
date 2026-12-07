import { isIP } from "node:net";
import type { AuditConfig } from "../lib/types.ts";
import type { AuditV2VisibilityQuery } from "../lib/audit-v2.ts";

export const googleAiModeMaxRequests = 2;
import { googleAiModeEngine } from "../lib/audit-observed-visibility.ts";
const referenceLimit = 100;
const maxResponseBytes = 1_500_000;
const languages: Record<string, string> = { English:"en", Arabic:"ar", Hebrew:"he", German:"de" };
const countries: Record<string, string> = {
  "United States":"us", "United Kingdom":"uk", Israel:"il",
  "Saudi Arabia":"sa", "United Arab Emirates":"ae", Germany:"de",
};

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const cleanHost = (hostname: string) => hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

export function googleAiModePrompts(config: AuditConfig) {
  if (config.trackGoogleAiMode !== true || config.authorized !== true || config.keywordSource === "extracted") return [];
  const seen = new Set<string>();
  return config.keywords.flatMap(raw => {
    if (seen.size >= googleAiModeMaxRequests || /[\u0000-\u001f\u007f]/.test(raw)) return [];
    const phrase = raw.normalize("NFC").trim().replace(/\s+/gu, " ");
    // Do not submit clearly personal query strings or apparent credential values to a provider.
    if (!phrase || phrase.length > 120 || /[\w.+-]+@[\w.-]+\.[a-z]{2,}|[?&](token|api[_-]?key|password|secret|session|signature)=/i.test(phrase)) return [];
    const key = phrase.toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);
    return [phrase];
  });
}

function citationUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return null;
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
      isIP(host) || !host.includes(".") || /\.(local|localhost|internal|test|invalid)$/.test(host)) return null;
  url.search = ""; url.hash = "";
  return url;
}

export function readGoogleAiMode(payload: unknown, domain: string): Pick<AuditV2VisibilityQuery,"state"|"citations"|"siteCitations"|"sourceLinks"> {
  const body = object(payload);
  const engine = object(body?.search_parameters)?.engine;
  if (!body || (typeof engine === "string" && engine !== "google_ai_mode") || body.error || /^(error|queued|processing)$/i.test(String(object(body?.search_metadata)?.status ?? "")))
    return { state:"provider_unavailable", citations:0, siteCitations:0 };
  if (!Array.isArray(body.text_blocks) || !body.text_blocks.some(item => object(item) && Object.keys(object(item)!).length > 0))
    return { state:"feature_not_returned", citations:0, siteCitations:0 };

  const references = Array.isArray(body.references) ? body.references : [];
  const unique = new Map<string, URL>();
  let partial = references.length > referenceLimit;
  for (const reference of references.slice(0, referenceLimit)) {
    const parsed = citationUrl(object(reference)?.link);
    if (!parsed) { partial = true; continue; }
    const key = cleanHost(parsed.hostname) + parsed.pathname;
    if (!unique.has(key)) unique.set(key, parsed);
  }
  const ours = (url: URL) => {
    const source = cleanHost(url.hostname);
    return source === cleanHost(domain) || source.endsWith("." + cleanHost(domain));
  };
  const links = [...unique.values()];
  const matching = links.filter(ours);
  return { state: links.length && !partial ? "citations_observed" : "data_incomplete",
    citations: links.length, siteCitations: matching.length,
    ...(links.length ? { sourceLinks:[...matching, ...links.filter(url => !ours(url))].slice(0, 20).map(url => url.href) } : {}) };
}

async function boundedJson(response: Response) {
  if (!response.body || Number(response.headers.get("content-length")) > maxResponseBytes) {
    await response.body?.cancel();
    return null;
  }
  const input = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await input.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxResponseBytes) { await input.cancel(); return null; }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally { input.releaseLock(); }
}

export async function collectGoogleAiMode(config: AuditConfig, dependencies: {
  getPersonalKey: () => string;
  request?: typeof fetch;
  canContinue?: () => boolean;
  now?: () => Date;
}) {
  const phrases = googleAiModePrompts(config);
  if (!phrases.length || dependencies.canContinue?.() === false) return [];
  const gl = countries[config.country], hl = languages[config.language];
  if (!gl || !hl || !URL.canParse(config.url) || !["Mobile","Desktop"].includes(config.device)) return [];
  const domain = new URL(config.url).hostname;
  const now = dependencies.now ?? (() => new Date());
  const market = [config.city, config.country].filter(Boolean).join(", ");
  let key = "";
  try { key = dependencies.getPersonalKey().trim(); } catch { /* Corrupt/absent integration key is unavailable. */ }
  const rows: AuditV2VisibilityQuery[] = [];
  for (const phrase of phrases) {
    if (dependencies.canContinue?.() === false) break;
    const base = {phrase, provider:"SerpApi", engine:googleAiModeEngine, checkedAt:now().toISOString(),
      language:config.language, device:config.device, market};
    let result: ReturnType<typeof readGoogleAiMode> = {state:"provider_unavailable", citations:0, siteCitations:0};
    if (key) {
      const params = new URLSearchParams({ engine:"google_ai_mode", q:phrase, gl, hl,
        location:market, device:config.device.toLowerCase(), api_key:key, no_cache:"true" });
      try {
        const response = await (dependencies.request ?? fetch)("https://serpapi.com/search.json?" + params,
          {signal:AbortSignal.timeout(12_000), redirect:"error"});
        if (response.ok) result = readGoogleAiMode(await boundedJson(response), domain);
        else await response.body?.cancel();
      } catch { /* Do not store or log exception details, credentials or provider response text. */ }
    }
    rows.push({...base,...result});
  }
  return rows;
}
