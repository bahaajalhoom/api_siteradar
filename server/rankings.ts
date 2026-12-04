import type { AnswerObservation, AuditConfig, RankRecord } from "../lib/types.ts";
import { getSecret } from "./secrets.ts";
import { z } from "zod";
const resultSchema = z.object({
  answer_box: z.unknown().optional(),
  ai_overview: z.unknown().optional(),
  related_searches: z.array(z.object({ query: z.string() }).catch({ query: "" })).catch([]).optional(),
  related_questions: z.array(z.object({ question: z.string() }).catch({ question: "" })).catch([]).optional(),
  organic_results: z
    .array(
      z.object({
        position: z.number().int().positive(),
        link: z.string().url(),
        title: z.string().default(""),
      }),
    )
    .optional(),
  error: z.string().optional(),
  serpapi_pagination: z.object({ next: z.string().optional() }).optional(),
  search_parameters: z
    .object({
      location_used: z.string().optional(),
      google_domain: z.string().optional(),
    })
    .optional(),
  search_information: z
    .object({
      query_displayed: z.string().optional(),
      spelling_fix: z.string().optional(),
      organic_results_state: z.string().optional(),
    })
    .optional(),
});

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function observeSearchAnswers(data: Record<string, unknown>, domain: string): NonNullable<RankRecord["answers"]> {
  const observe = (surface: unknown, values: unknown[]): AnswerObservation => {
    if (surface === undefined || surface === null) return { state: "not_returned" };
    const urls = values.slice(0, 100).flatMap(value => {
      if (typeof value !== "string" || value.length > 2000 || !URL.canParse(value)) return [];
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password ? [url] : [];
    });
    if (!urls.length) return { state: "sources_unavailable" };
    return { state: "observed", links: [...new Set(urls
      .filter(url => url.hostname === domain || url.hostname.endsWith("." + domain))
      .map(url => url.href))].slice(0, 10) };
  };
  const references = object(data.ai_overview)?.references;
  return {
    answerBox: observe(data.answer_box, [object(data.answer_box)?.link]),
    aiOverview: observe(data.ai_overview, Array.isArray(references) ? references.slice(0, 100).map(row => object(row)?.link) : []),
  };
}

export async function resolveDeferredOverview(data: Record<string, unknown>, key: string, domain: string, enabled: boolean, request = fetch): Promise<AnswerObservation> {
  const initial = observeSearchAnswers(data, domain).aiOverview;
  const token = object(data.ai_overview)?.page_token;
  if (!enabled || initial.state !== "sources_unavailable" || typeof token !== "string" || !token || token.length > 8192) return initial;
  const query = new URLSearchParams({ engine: "google_ai_overview", page_token: token, api_key: key });
  try {
    const response = await request(`https://serpapi.com/search.json?${query}`, {
      signal: AbortSignal.timeout(10_000), redirect: "error",
    });
    if (!response.ok) return initial;
    const payload = object(await response.json());
    if (!payload || payload.error) return initial;
    const resolved = observeSearchAnswers(payload, domain).aiOverview;
    return resolved.state === "observed" ? resolved : initial;
  } catch {
    return initial;
  }
}
const countries: Record<string, string> = {
  "United States": "us",
  "United Kingdom": "uk",
  Israel: "il",
  "Saudi Arabia": "sa",
  "United Arab Emirates": "ae",
  Germany: "de",
};
const languages: Record<string, string> = {
  English: "en",
  Arabic: "ar",
  Hebrew: "he",
  German: "de",
};
export async function checkRankings(
  owner: string,
  config: AuditConfig,
  personalOnly = false,
): Promise<RankRecord[] | null> {
  const key = getSecret(owner, "serpapi", !personalOnly);
  if (!key) return null;
  const records: RankRecord[] = [];
  const domain = new URL(config.url).hostname.replace(/^www\./, "");
  // Bound usage of the shared service account. Personal integrations retain their own quota.
  const keywords = key === process.env.SERPAPI_API_KEY ? config.keywords.slice(0, 4) : config.keywords;
  let overviewBudget = process.env.SERPAPI_AI_OVERVIEW_FOLLOWUP === "true" && key !== process.env.SERPAPI_API_KEY ? 2 : 0;
  for (const phrase of keywords) {
    const query = new URLSearchParams({
      engine: "google",
      q: phrase,
      gl: countries[config.country] ?? "us",
      hl: languages[config.language] ?? "en",
      device: config.device.toLowerCase(),
      location: config.city ? `${config.city}, ${config.country}` : config.country,
      google_domain: "google.com",
      api_key: key,
    });
    const results: RankRecord['results'] = [];
    let context: RankRecord['context'];
    let relatedSearches: string[] | undefined;
    let relatedQuestions: string[] | undefined;
    let answers: RankRecord["answers"];
    let offset = 0;
    let failure: string | undefined;
    try {
      for (let page = 0; page < 3 && results.length < 30; page++) {
        query.set('start', String(offset));
        const response = await fetch(`https://serpapi.com/search.json?${query}`, {
          signal: AbortSignal.timeout(25000),
          redirect: 'error',
        });
        if (!response.ok) throw new Error('Search request failed. Check the provider credentials and credits.');
        const data = resultSchema.parse(await response.json());
        if (data.error) throw new Error('The provider rejected the search query.');
        if (page === 0) {
          answers = observeSearchAnswers(data, domain);
          if (overviewBudget > 0 && answers.aiOverview.state === "sources_unavailable" && typeof object(data.ai_overview)?.page_token === "string") {
            overviewBudget--;
            answers.aiOverview = await resolveDeferredOverview(data, key, domain, true);
          }
          relatedSearches = data.related_searches?.map(row => row.query.trim().slice(0, 200)).filter(Boolean).slice(0, 12);
          relatedQuestions = data.related_questions?.map(row => row.question.trim().slice(0, 200)).filter(Boolean).slice(0, 12);
        }
        context ??= {
          requestedLocation: query.get("location") ?? config.country,
          locationUsed: data.search_parameters?.location_used,
          googleDomain: data.search_parameters?.google_domain ?? "google.com",
          queryDisplayed: data.search_information?.query_displayed,
          spellingSuggestion: data.search_information?.spelling_fix,
          resultState: data.search_information?.organic_results_state,
        };
        if (!data.organic_results) throw new Error('The provider returned no parseable organic results.');
        for (const item of data.organic_results) {
          const url = new URL(item.link);
          const position = offset + item.position;
          if (position > 30 || !['https:', 'http:'].includes(url.protocol) || results.some(x => x.url === url.href)) continue;
          results.push({ position, url: url.href, title: item.title, domain: url.hostname.replace(/^www\./, '') });
        }
        const next = data.serpapi_pagination?.next;
        if (!next) break;
        // Keep the original request and credentials scoped to SerpApi.
        const nextOffset = Number(new URL(next).searchParams.get('start'));
        if (!Number.isInteger(nextOffset) || nextOffset <= offset || nextOffset >= 30) break;
        offset = nextOffset;
      }
    } catch (e) {
      failure = e instanceof Error && !e.message.includes(key) ? e.message : 'Search provider request failed.';
    }
    const observed = results.sort((a, b) => a.position - b.position).slice(0, 30);
    const match = observed.find(x => x.domain === domain || x.domain.endsWith(`.${domain}`));
    records.push({phrase, position:match?.position ?? null,url:match?.url ?? null,searched:observed.length,results:observed,checkedAt:new Date().toISOString(),context,relatedSearches,relatedQuestions,answers,
      ...(failure && (observed.length ? {coverageNote:'Partial snapshot. A later results page could not be checked.'} : {error:failure})),
    });
  }
  return records;
}
