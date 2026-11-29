import type { CheerioAPI } from "cheerio";
import type { Finding } from "../lib/types.ts";

type AddFinding = (
  rule: string,
  name: string,
  category: Finding["category"],
  severity: Finding["severity"],
  evidence: string,
  recommendation: string,
  kind?: Finding["kind"],
) => void;

export function checkArabicHtml($: CheerioAPI, title: string, text: string, pageUrl: string, canonical: string, add: AddFinding) {
  const lang = $("html").attr("lang")?.trim() ?? "";
  const arabicLanguage = /^ar(?:-|$)/i.test(lang);
  const sample = (text || title).slice(0, 4000);
  const letters = sample.match(/\p{Letter}/gu)?.length ?? 0;
  const arabicLetters = sample.match(/(?=\p{Letter})\p{Script=Arabic}/gu)?.length ?? 0;
  // Script detection is a heuristic. A short name or a quote is insufficient.
  const mainlyArabicScript = arabicLetters >= 20 && arabicLetters / letters >= 0.65;
  const englishLanguage = /^en(?:-|$)/i.test(lang);
  const alternatives = $('link[rel~="alternate" i][hreflang]');
  const hasArabicAlternative = alternatives.toArray().some(link => /^ar(?:[-_]|$)/i.test($(link).attr("hreflang")?.trim() ?? ""));
  const knownOtherScriptLanguage = /^(?:fa|ur|ps|sd|ku|ug|ckb)(?:-|$)/i.test(lang);
  if (!arabicLanguage && (!mainlyArabicScript || knownOtherScriptLanguage) && !(englishLanguage && hasArabicAlternative)) return;

  reportLocalizedAlternates($, pageUrl, canonical, lang, add);
  if (!arabicLanguage && (!mainlyArabicScript || knownOtherScriptLanguage)) return;

  if (lang && !arabicLanguage && mainlyArabicScript)
    add("AR-LANG-001", "Review the language of Arabic-script content", "Accessibility", "Low",
      `HTML lang="${lang}". Arabic-script letters make up ${arabicLetters} of ${letters} sampled letters.`,
      "Set the root lang to the primary language, such as ar for Arabic. Mark passages in other languages separately.",
      "Needs review");

  const schemaLanguages = new Set<string>();
  $('script[type="application/ld+json"]').each((_, element) => {
    try {
      const data = JSON.parse($(element).text());
      const nodes = Array.isArray(data) ? data : Array.isArray(data?.["@graph"]) ? data["@graph"] : [data];
      for (const node of nodes) {
        if (typeof node?.inLanguage === "string" && ["WebPage", "Article", "BlogPosting", "NewsArticle"].some(
          kind => [node["@type"]].flat().includes(kind),
        )) schemaLanguages.add(node.inLanguage);
      }
    } catch { /* The general JSON-LD parser reports syntax errors. */ }
  });
  if (arabicLanguage && schemaLanguages.size && [...schemaLanguages].every(language => !/^ar(?:-|$)/i.test(language)))
    add("AR-SCHEMA-001", "Structured data declares a different content language", "SEO", "Low",
      `HTML lang="${lang}" and content schema inLanguage=${[...schemaLanguages].join(", ")}.`,
      "Check the language of each structured WebPage or Article entity and set inLanguage to match its content.", "Needs review");

  const dir = $("html").attr("dir")?.trim().toLowerCase() ?? "";
  if (dir !== "rtl")
    add("AR-DIR-001", "Review the page direction for Arabic content", "Accessibility", "Low",
      dir ? `HTML dir="${dir}".` : "The root html element has no dir attribute.",
      "If the page is primarily Arabic, set dir=\"rtl\" on html and isolate inline text that needs a different direction.",
      "Needs review");

  const replacementCount = `${title} ${sample}`.match(/\uFFFD/g)?.length ?? 0;
  if (replacementCount)
    add("AR-ENCODING-001", "Arabic page contains replacement characters", "Technical", "Low",
      `Found ${replacementCount} Unicode replacement characters in the sampled title and body text.`,
      "Inspect the source text and confirm that saved content and HTTP encoding use UTF-8.",
      "Needs review");

  const modernCharset = $("meta[charset]").first().attr("charset")?.trim();
  const legacyCharset = modernCharset ? undefined : $('head meta[http-equiv="content-type" i][content]')
    .toArray().map(meta => {
      const content = $(meta).attr("content") ?? "";
      const match = /^\s*text\/html\s*;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;"'=]+))/i.exec(content);
      return (match?.[1] ?? match?.[2] ?? match?.[3])?.trim();
    }).find(Boolean);
  const charset = modernCharset || legacyCharset;
  if (charset && !/^utf-8$/i.test(charset))
    add("AR-CHARSET-001", "Arabic page declares a non-UTF-8 charset", "Technical", "Low",
      modernCharset ? `HTML meta charset="${charset}".` : `HTML meta http-equiv="Content-Type" declares charset="${charset}".`,
      "Review the HTTP Content-Type and source encoding before migrating both the content and its declaration to UTF-8.",
      "Needs review");
}

const localizedLanguageTag = /^(ar|en)(?:-[a-z]{4})?(?:-[a-z]{2})?$/i;

function reportLocalizedAlternates($: CheerioAPI, pageUrl: string, canonical: string, lang: string, add: AddFinding) {
  const malformed = new Set<string>();
  const missingUrls = new Set<string>();
  const languageUrls = new Map<string, Set<string>>();
  const localizedUrl = (raw: string, base?: string) => {
    if (!raw || !URL.canParse(raw, base)) return null;
    const url = new URL(raw, base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) return null;
    return url.href;
  };

  $('link[rel~="alternate" i][hreflang]').each((_, el) => {
    const value = $(el).attr("hreflang")?.trim().toLowerCase() ?? "";
    if (!/^(ar|en)(?:[-_]|$)/i.test(value)) return;
    if (!localizedLanguageTag.test(value)) malformed.add(value);
    const href = localizedUrl($(el).attr("href")?.trim() ?? "");
    if (!href) {
      missingUrls.add(value);
      return;
    }
    const destinations = languageUrls.get(value) ?? new Set<string>();
    destinations.add(href);
    languageUrls.set(value, destinations);
  });

  if (malformed.size)
    add("AR-HREFLANG-001", "Arabic hreflang declarations need review", "SEO", "Low",
      `Unexpected language annotation syntax: ${[...malformed].join(", ")}.`,
      "Use supported forms such as ar, ar-SA, en, or en-US. Separate subtags with hyphens.", "Needs review");

  if (missingUrls.size)
    add("AR-HREFLANG-002", "Language alternates need absolute URLs", "SEO", "Low",
      `No absolute HTTP(S) URL without a fragment was found for: ${[...missingUrls].join(", ")}.`,
      "Set each Arabic or English hreflang alternate to the full URL of its corresponding page.");

  const conflicts = [...languageUrls].filter(([, urls]) => urls.size > 1).map(([language]) => language);
  if (conflicts.length)
    add("AR-HREFLANG-003", "A language alternate points to multiple pages", "SEO", "Low",
      `Multiple URLs were declared for: ${conflicts.join(", ")}.`,
      "Choose one preferred URL per language and region on this page.", "Needs review");

  const primary = lang.split("-")[0].toLowerCase();
  if (primary !== "ar" && primary !== "en") return;

  const current = localizedUrl(pageUrl);
  const preferred = localizedUrl(canonical.trim(), pageUrl);
  if (current && (!canonical.trim() || preferred === current)) {
    const validAlternates = [...languageUrls].filter(([tag]) => localizedLanguageTag.test(tag));
    const hasTranslation = validAlternates.some(([tag, urls]) =>
      tag.split("-")[0] !== primary && [...urls].some(url => url !== current),
    );
    const hasSelfReference = validAlternates.some(([tag, urls]) =>
      tag.split("-")[0] === primary && urls.has(current),
    );
    if (hasTranslation && !hasSelfReference)
      add("AR-HREFLANG-004", "Language alternates are missing a self-reference", "SEO", "Low",
        `HTML lang="${lang}" lists a translated alternate but no same-language alternate for ${pageUrl}.`,
        "Add an HTML hreflang alternate for this page using its own language and full URL.", "Needs review");
  }

  if (!preferred || preferred === current) return;
  const matching = [...languageUrls].filter(([, values]) => values.has(preferred)).map(([key]) => key.split("-")[0]);
  if (matching.length && !matching.includes(primary))
    add("AR-CANONICAL-001", "Canonical points to an alternate language", "SEO", "Low",
      `HTML lang="${lang}". The canonical ${preferred} matches a ${matching.join(", ")} alternate.`,
      "Review whether each translated page should canonicalize to its preferred URL in the same language.", "Needs review");
}
