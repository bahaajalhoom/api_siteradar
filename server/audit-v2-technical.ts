import { load, type CheerioAPI } from "cheerio";
import { auditV2RuleVersion, type AuditV2Check, type AuditV2PageInput } from "../lib/audit-v2.ts";

type Status = AuditV2Check["status"];
type Evidence = AuditV2Check["evidence"][number];
type Rule = Pick<AuditV2Check, "category" | "title" | "severity" | "impact" | "recommendation" | "source" | "estimatedEffort" | "rootCauseGroup">;
type Result = { status: Status; evidence: Evidence[] };

const http = "HTTP response";
const dom = "HTML snapshot";
const rawAndRendered = "Initial and rendered HTML";
const sample = "Crawled HTML and HTTP responses";

function technical(title: string, severity: Rule["severity"], source: string, recommendation: string, rootCauseGroup?: string): Rule {
  return { category: "technical", title, severity, source, impact: "indexing", recommendation, estimatedEffort: "medium", rootCauseGroup };
}

function onPage(title: string, severity: Rule["severity"], recommendation: string, impact: Rule["impact"] = "content"): Rule {
  return { category: "on_page", title, severity, source: dom, impact, recommendation, estimatedEffort: "small" };
}

const rules = {
  "SEO-HTTP-5XX": technical("Server returned an HTTP 5xx response", "high", http, "Check server logs for the affected URL and verify that the route returns a successful response."),
  "SEO-HTTP-4XX": technical("URL returned an HTTP 4xx response", "notice", http, "Verify whether the response is expected before restoring the route or updating its links."),
  "SEO-HTTP-SOFT-404-CANDIDATE": technical("Successful response resembles a not-found page", "low", sample, "Verify the page in a browser. Return HTTP 404 or 410 if the content is genuinely unavailable."),
  "SEO-HTTP-4XX-INTERNAL": technical("Internal links point to HTTP 4xx responses", "medium", sample, "Update the source pages to link to the intended working destinations or restore the missing routes."),
  "CRAWL-REDIRECT-CHAIN": technical("URL uses a long redirect chain", "low", http, "Point the first redirect and internal links directly to the final destination."),
  "CRAWL-LOOP": technical("Redirect path revisits a URL", "high", http, "Remove the circular redirect and point the source URL to a reachable destination."),
  "CRAWL-PARAMETER-DUPLICATES": technical("Parameterized URL declares a clean canonical", "notice", sample, "Verify the parameter's purpose and link to the clean URL where the parameter adds no user value."),
  "SEO-ROBOTS-CONFLICT": technical("Googlebot index directives conflict", "medium", sample, "Make index directives consistent across the response headers and HTML.", "index-directive"),
  "SEO-INDEX-NOINDEX": technical("Googlebot received a noindex directive", "notice", sample, "Verify the exclusion against the intended indexability of this URL.", "index-directive"),
  "SEO-INDEX-IMPORTANT-NOINDEX": technical("Homepage received a noindex directive", "high", sample, "Confirm that the homepage is intended to be searchable, then remove unintended noindex directives.", "index-directive"),
  "SEO-CANONICAL-MULTIPLE": technical("Document has conflicting canonical declarations", "medium", dom, "Declare a single preferred canonical URL in the document head.", "canonical-target"),
  "SEO-CANONICAL-MISSING": technical("Document has no declared HTML canonical", "notice", dom, "Consider declaring a preferred URL if alternate URLs can serve equivalent content."),
  "SEO-CANONICAL-INVALID-TARGET": technical("Canonical target needs attention", "medium", sample, "Set a valid canonical URL that resolves directly to an indexable page, and verify intentional cross-origin canonicals.", "canonical-target"),
  "SEO-JS-INDEXING-CHANGE": technical("JavaScript changes indexing signals", "medium", rawAndRendered, "Serve the intended canonical and indexing directives in the initial HTML and preserve them after hydration."),
  "SEO-JS-METADATA-CHANGE": { ...onPage("Metadata changes after rendering", "notice", "Verify that initial and rendered metadata describe the same page."), source: rawAndRendered },
  "AR-HREFLANG-INVALID": technical("HTML hreflang declarations are invalid", "low", dom, "Use valid language and region codes with absolute HTTP(S) alternate URLs and one destination per locale."),
  "AR-HREFLANG-SELF-REFERENCE-MISSING": technical("HTML hreflang lacks a matching self-reference", "low", dom, "Include this page's preferred URL as an alternate using its language and locale."),
  "AR-HREFLANG-RECIPROCAL-MISSING": technical("Sampled alternate lacks a return hreflang link in HTML", "low", sample, "Check the alternate group's HTML, HTTP headers, and sitemap, then add a matching return annotation where the group is declared."),
  "AR-CANONICAL-CROSS-LANGUAGE": technical("Canonical points to a different language", "medium", sample, "Verify the language of the destination and use a same-language canonical for each independently indexable translation.", "canonical-target"),
  "SEO-TITLE-MISSING": onPage("Page title is missing", "medium", "Add a title element to the document head that describes the page."),
  "SEO-TITLE-EMPTY": onPage("Page title is empty", "medium", "Put a descriptive title in the existing title element."),
  "SEO-TITLE-TOO-LONG": onPage("Page title length merits a preview", "notice", "Preview the title in search results and keep its distinguishing information near the start."),
  "SEO-TITLE-TOO-SHORT": onPage("Page title is unusually short", "notice", "Check whether the title distinguishes the page from other pages in search results."),
  "SEO-TITLE-DUPLICATE": onPage("Sampled pages share the same title", "low", "Give independently indexable pages distinct titles that reflect their purpose."),
  "SEO-DESCRIPTION-MISSING": onPage("Meta description is missing", "low", "Add a meta description summarizing the page's distinct content."),
  "SEO-DESCRIPTION-EMPTY": onPage("Meta description is empty", "low", "Write a summary in the existing meta description element."),
  "SEO-DESCRIPTION-DUPLICATE": onPage("Sampled pages share the same meta description", "low", "Write a distinct summary for each independently indexable page."),
  "SEO-H1-MISSING": onPage("Page lacks a nonempty H1", "low", "Use a descriptive H1 for the main topic."),
  "SEO-H1-MULTIPLE": onPage("Page has multiple H1 elements", "notice", "Check that the top-level headings communicate the page structure."),
  "SEO-HEADING-HIERARCHY-ISSUE": onPage("Heading sequence skips a level", "low", "Review the heading sequence and use nested heading levels that reflect the page's sections.", "ux"),
  "SEO-LANG-MISSING-OR-INVALID": onPage("HTML language is absent or invalid", "low", "Set the root html lang attribute to a valid language tag that describes the primary content.", "ux"),
  "AR-DIR-MISMATCH": onPage("Arabic page direction merits review", "low", "Check the base direction of the Arabic layout and use dir=rtl on the root element where appropriate.", "ux"),
  "AR-ENCODING-ISSUE": onPage("Arabic page shows possible encoding damage", "low", "Inspect the source and align the content encoding with the HTTP and HTML charset declarations.", "ux"),
  "SEO-CHARSET-MISSING": onPage("HTML lacks a declared character encoding", "notice", "Verify the HTTP Content-Type supplies the encoding or add an early UTF-8 meta charset declaration.", "ux"),
  "SEO-VIEWPORT-MISSING": onPage("HTML lacks a viewport declaration", "low", "Set a responsive viewport and verify the layout on mobile devices.", "ux"),
  "SEO-OPEN-GRAPH-MISSING": onPage("Open Graph title or description is missing", "notice", "Add an Open Graph title and description if you need control over sharing previews."),
  "SEO-TWITTER-METADATA-MISSING": onPage("Twitter card type is missing", "notice", "Declare an appropriate card type if you need control over the sharing preview."),
  "SEO-ALT-MISSING-IMAGE": onPage("Image lacks an alt attribute", "low", "Add descriptive alt text for meaningful images and an empty alt attribute for decorative images.", "ux"),
  "SEO-IMAGE-DIMENSIONS-MISSING": onPage("Image has no valid intrinsic dimensions in HTML", "notice", "Reserve the image's layout space with intrinsic dimensions or a CSS aspect ratio.", "ux"),
  "SEO-INTERNAL-LINK-ANCHOR-VAGUE": onPage("Internal link has generic anchor text", "low", "Use a link label that describes the destination when read by itself.", "ux"),
} satisfies Record<string, Rule>;

type RuleId = keyof typeof rules;
const robotsSelector = 'head meta[name="robots" i], head meta[name="googlebot" i]';
const canonicalSelector = 'head link[rel~="canonical" i]';
const alternateSelector = 'head link[rel~="alternate" i][hreflang]';
const descriptionSelector = 'head meta[name="description" i]';
const arabicMarks = /[\u0640\u064b-\u065f\u0670]/g;
const maxEvidence = 12;

function webUrl(value: string | undefined, base?: string) {
  const raw = value?.trim();
  if (!raw || !URL.canParse(raw, base)) return null;
  const url = new URL(raw, base);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
  url.hash = "";
  return url.href;
}

// The evaluator retains URL identity for scoring. Evidence does not repeat query parameters.
function displayUrl(value: string) {
  return value.split("?")[0].slice(0, 220);
}

function languageTag(value: string) {
  try {
    return Intl.getCanonicalLocales(value)[0]?.toLowerCase() ?? "";
  } catch {
    return "";
  }
}

function primaryLanguage(tag: string) {
  return tag.split("-")[0];
}

function robotsSignals($: CheerioAPI | undefined, header: AuditV2PageInput["robotsHeader"]) {
  const directives = new Set<string>();
  function collect(token: string) {
    if (["index", "noindex", "follow", "nofollow"].includes(token)) directives.add(token);
    if (token === "none") { directives.add("noindex"); directives.add("nofollow"); }
    if (token === "all") { directives.add("index"); directives.add("follow"); }
  }
  if ($) {
    $(robotsSelector).each((_, node) => {
      const content = ($(node).attr("content") ?? "").toLowerCase();
      for (const token of content.split(/[\s,]+/)) collect(token);
    });
  }
  for (const field of typeof header === "string" ? [header] : header ?? []) {
    let applicable = true;
    for (const part of field.toLowerCase().split(",")) {
      let token = part.trim();
      const prefix = /^(\*|[a-z][\w-]*):\s*(.*)$/.exec(token);
      if (prefix) {
        const [, name, directive] = prefix;
        if (["max-snippet", "max-image-preview", "max-video-preview", "unavailable_after"].includes(name)) continue;
        applicable = name === "googlebot" || name === "*";
        token = directive;
      }
      if (applicable) collect(token);
    }
  }
  return {
    noindex: directives.has("noindex"),
    nofollow: directives.has("nofollow"),
    conflict: (directives.has("index") && directives.has("noindex")) ||
      (directives.has("follow") && directives.has("nofollow")),
    text: [...directives].sort().join(", ") || "No explicit index or follow directive",
  };
}

function documentSnapshot(html: string | undefined, url: string) {
  if (!html?.trim()) return undefined;
  const $ = load(html);
  const base = webUrl($("base[href]").first().attr("href"), url) ?? url;
  const canonicals = $(canonicalSelector).toArray().map(node => webUrl($(node).attr("href"), base));
  const lang = $("html").attr("lang")?.trim() ?? "";
  const alternates = $(alternateSelector).toArray().map(node => {
    const rawLang = $(node).attr("hreflang")?.trim().toLowerCase() ?? "";
    const href = $(node).attr("href")?.trim();
    return {
      lang: rawLang === "x-default" ? rawLang : languageTag(rawLang),
      url: href?.includes("#") ? null : webUrl(href),
    };
  });
  return { $, base, canonicals, lang: languageTag(lang), alternates };
}

function usableStatus(status: number) {
  return status >= 200 && status < 300 && status !== 204 && status !== 205 && status !== 206;
}

function inspect(input: AuditV2PageInput, url: string) {
  const original = documentSnapshot(input.originalHtml, url);
  const current = documentSnapshot(input.html, url);
  const initialRobots = robotsSignals(original?.$, input.robotsHeader);
  const currentRobots = robotsSignals(current?.$, input.robotsHeader);
  const redirects: string[] = [];
  for (const hop of input.redirectChain ?? []) {
    const target = webUrl(hop, redirects.at(-1) ?? url);
    if (target) redirects.push(target);
  }
  if (input.redirectChain && redirects.length && redirects.at(-1) !== url) redirects.push(url);
  return { input, url, original, current, initialRobots, currentRobots, redirects };
}

type Page = ReturnType<typeof inspect>;
type Document = NonNullable<Page["current"]>;
type RecordResult = (ruleId: RuleId, url: string, ...results: Result[]) => void;

function evidence(url: string, observedValue: string, selector?: string): Evidence {
  return { url: displayUrl(url), selector, observedValue: observedValue.slice(0, 300) };
}

function outcome(status: Status, ...evidence: Evidence[]): Result {
  return { status, evidence };
}

function flag(failed: boolean, item: Evidence, status: Status = "observed") {
  return failed ? outcome(status, item) : outcome("passed");
}

function canonicalTarget(doc: Document) {
  const targets = new Set(doc.canonicals);
  return targets.size === 1 ? doc.canonicals[0] : undefined;
}

function noindex(page: Page) {
  return page.initialRobots.noindex || page.currentRobots.noindex;
}

function analyzeHttp(page: Page, record: RecordResult) {
  const { url, input, current } = page;
  const { status } = input;
  const response = evidence(url, status >= 200 ? `HTTP ${status}` : "No final HTTP response supplied");
  const clientError = status >= 400 && status < 500;
  for (const [rule, failed] of [["SEO-HTTP-5XX", status >= 500 && status <= 599], ["SEO-HTTP-4XX", clientError]] as const) {
    record(rule, url, status < 200 || status > 599 ? outcome("unknown", response) : flag(failed, response));
  }
  if (status !== 200) return record("SEO-HTTP-SOFT-404-CANDIDATE", url, outcome("not_applicable"));
  if (!current) return record("SEO-HTTP-SOFT-404-CANDIDATE", url, outcome("unknown", evidence(url, "HTML was unavailable")));
  const errorHeading = /^(?:(?:error\s+)?404(?:\s*[-:–—]?\s*(?:page )?not found)?|(?:page )?not found|الصفحة غير موجودة)[.!]?$/iu;
  const selector = ["head title", "h1"].find(query => errorHeading.test(current.$(query).first().text().trim()));
  record("SEO-HTTP-SOFT-404-CANDIDATE", url, flag(!!selector,
    evidence(url, "HTTP 200 with a not-found label", selector), "needs_review"));
}

function analyzeRedirects(url: string, traces: string[][], record: RecordResult) {
  if (!traces.length) {
    const unavailable = outcome("unknown", evidence(url, "Redirect path unavailable"));
    record("CRAWL-LOOP", url, unavailable);
    record("CRAWL-REDIRECT-CHAIN", url, unavailable);
    return;
  }
  const loop = traces.find(trace => new Set(trace).size !== trace.length);
  const nonLoops = traces.filter(trace => new Set(trace).size === trace.length);
  const long = nonLoops.find(trace => trace.length > 3);
  record("CRAWL-LOOP", url, loop
    ? outcome("observed", evidence(url, loop.map(displayUrl).join(" → "))) : outcome("passed"));
  record("CRAWL-REDIRECT-CHAIN", url, long
    ? outcome("observed", evidence(url, long.map(displayUrl).join(" → ")))
    : outcome(nonLoops.length ? "passed" : "not_applicable"));
}

function analyzeIndexing(page: Page, pages: Map<string, Page>, redirectSources: Set<string>, record: RecordResult) {
  const { url, current, original, currentRobots, initialRobots } = page;
  const robots = evidence(url, `Initial: ${initialRobots.text}; current: ${currentRobots.text}`, 'X-Robots-Tag and robots meta');
  const hasConflict = currentRobots.conflict || initialRobots.conflict;
  // Header evidence remains usable when the document body is absent.
  record("SEO-ROBOTS-CONFLICT", url, hasConflict || current
    ? flag(hasConflict, robots)
    : outcome("unknown", evidence(url, "HTML was unavailable")));
  record("SEO-INDEX-NOINDEX", url, !noindex(page) && !current
    ? outcome("unknown", evidence(url, "HTML was unavailable"))
    : flag(noindex(page), robots));
  const homepage = new URL(url);
  if (homepage.pathname === "/" && !homepage.search) {
    record("SEO-INDEX-IMPORTANT-NOINDEX", url, !noindex(page) && !current
      ? outcome("unknown", evidence(url, "Homepage HTML was unavailable"))
      : flag(noindex(page), robots, "needs_review"));
  }
  if (!current) {
    for (const rule of ["SEO-CANONICAL-MISSING", "SEO-CANONICAL-MULTIPLE", "SEO-CANONICAL-INVALID-TARGET", "SEO-JS-INDEXING-CHANGE", "SEO-JS-METADATA-CHANGE"] as const) {
      record(rule, url, outcome("unknown", evidence(url, "HTML was unavailable")));
    }
    return;
  }

  const canonicals = new Set(current.canonicals);
  const canonical = canonicalTarget(current);
  const excludedWithoutCandidate = !canonicals.size && noindex(page) && !hasConflict;
  record("SEO-CANONICAL-MISSING", url, excludedWithoutCandidate
    ? outcome("not_applicable", evidence(url, "No canonical expected for a noindex document", canonicalSelector))
    : flag(!canonicals.size, evidence(url, "Absent", canonicalSelector)));
  record("SEO-CANONICAL-MULTIPLE", url, flag(canonicals.size > 1, evidence(url,
    [...canonicals].map(target => target ? displayUrl(target) : "Invalid URL").join(" | "), canonicalSelector)));
  if (canonicals.size > 1 || !canonicals.size) {
    record("SEO-CANONICAL-INVALID-TARGET", url, outcome("not_applicable"));
  } else if (!canonical) {
    record("SEO-CANONICAL-INVALID-TARGET", url, outcome("observed", evidence(url, "Missing or invalid HTTP(S) URL", canonicalSelector)));
  } else {
    const target = pages.get(canonical);
    const reason = redirectSources.has(canonical) || (target && target.input.status >= 300 && target.input.status < 400)
      ? "redirects"
      : target && target.input.status >= 400 && target.input.status <= 599 && target.input.status !== 429
        ? `returned HTTP ${target.input.status}`
        : target && noindex(target) ? "has noindex" : null;
    const item = (text: string) => evidence(url, `${displayUrl(canonical)} ${text}`, canonicalSelector);
    if (reason) record("SEO-CANONICAL-INVALID-TARGET", url, outcome("observed", item(reason)));
    else if (new URL(canonical).origin !== new URL(url).origin) {
      record("SEO-CANONICAL-INVALID-TARGET", url, outcome("needs_review", item("has a different origin")));
    } else if (!target) record("SEO-CANONICAL-INVALID-TARGET", url, outcome("unknown", item("is not in the sample")));
    else if (!target.current || !usableStatus(target.input.status)) {
      record("SEO-CANONICAL-INVALID-TARGET", url, outcome("unknown", item("has no conclusive HTML response")));
    } else record("SEO-CANONICAL-INVALID-TARGET", url, outcome("passed"));

    const targetLanguage = pages.get(canonical)?.current?.lang ||
      current.alternates.find(item => item.url === canonical && item.lang !== "x-default")?.lang;
    if (canonical !== url && current.lang) {
      const currentLanguage = primaryLanguage(current.lang);
      const language = targetLanguage && primaryLanguage(targetLanguage);
      record("AR-CANONICAL-CROSS-LANGUAGE", url, language
        ? flag(language !== currentLanguage, item(`uses ${language}; source uses ${currentLanguage}`), "needs_review")
        : outcome("unknown", item("has no known language")));
    }
  }
  if (!original) {
    const missing = outcome("unknown", evidence(url, "Initial and rendered snapshots were not both supplied"));
    record("SEO-JS-INDEXING-CHANGE", url, missing);
    record("SEO-JS-METADATA-CHANGE", url, missing);
    return;
  }
  const changes: Evidence[] = [];
  const canonicalsOf = (doc: Document) => [...new Set(doc.canonicals.map(value => value ?? "Invalid URL"))].sort();
  const before = canonicalsOf(original);
  const after = canonicalsOf(current);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    const show = (targets: string[]) => targets.map(displayUrl).join(" | ") || "Absent";
    changes.push(evidence(url, `Initial: ${show(before)} → rendered: ${show(after)}`, canonicalSelector));
  }
  const initialMeta = robotsSignals(original.$, undefined);
  const renderedMeta = robotsSignals(current.$, undefined);
  for (const [property, directive] of [["noindex", "noindex"], ["nofollow", "nofollow"]] as const) {
    if (initialMeta[property] !== renderedMeta[property]) {
      changes.push(evidence(url, `Initial: ${initialMeta[property] ? directive : "absent"} → rendered: ${renderedMeta[property] ? directive : "absent"}`, robotsSelector));
    }
  }
  record("SEO-JS-INDEXING-CHANGE", url, changes.length ? outcome("observed", ...changes) : outcome("passed"));
  const metadata = [
    ["head title", (doc: Document) => doc.$("head title").first().text()],
    [descriptionSelector, (doc: Document) => doc.$(descriptionSelector).first().attr("content") ?? ""],
    ["h1", (doc: Document) => doc.$("h1").toArray().map(node => doc.$(node).text().replace(/\s+/g, " ").trim()).join("\n")],
  ] as const;
  const changedFields = metadata.flatMap(([selector, value]) => {
    const before = value(original).trim().replace(/\s+/g, " ");
    const after = value(current).trim().replace(/\s+/g, " ");
    return before === after ? [] : [evidence(url, before && after ? "Text differs after rendering" :
      `Initial: ${before ? "present" : "absent"} → rendered: ${after ? "present" : "absent"}`, selector)];
  });
  record("SEO-JS-METADATA-CHANGE", url, changedFields.length ? outcome("observed", ...changedFields) : outcome("passed"));
}

function analyzeParameters(page: Page, doc: Document | undefined, pages: Map<string, Page>, record: RecordResult) {
  const { url } = page;
  const clean = new URL(url);
  if (!clean.search) return;
  clean.search = "";
  if (!doc) return record("CRAWL-PARAMETER-DUPLICATES", url, outcome("unknown", evidence(url, "HTML was unavailable")));
  if (canonicalTarget(doc) !== clean.href) return record("CRAWL-PARAMETER-DUPLICATES", url, outcome("not_applicable"));
  const target = pages.get(clean.href);
  record("CRAWL-PARAMETER-DUPLICATES", url, target?.current && usableStatus(target.input.status) && !noindex(target)
    ? outcome("needs_review", evidence(url, "The declared canonical is the sampled query-free URL", canonicalSelector))
    : outcome("unknown", evidence(url, "No usable indexable HTML for the query-free canonical in the sample", canonicalSelector)));
}

function analyzeLinks(page: Page, doc: Document, pages: Map<string, Page>, aliases: Map<string, string>, record: RecordResult) {
  const { url } = page;
  const { $, base } = doc;
  const origin = new URL(url).origin;
  const targets = new Set<string>();
  let vague = 0;
  $("a[href]").each((_, node) => {
    const link = $(node);
    const href = link.attr("href")?.trim();
    if (!href || href.startsWith("#")) return;
    const target = webUrl(href, base);
    if (!target || new URL(target).origin !== origin) return;
    targets.add(target);
    const label = (link.attr("aria-label") || link.text()).replace(/\s+/g, " ").trim().toLowerCase();
    if (/^(?:click here|here|read more|learn more|more|انقر هنا|اضغط هنا|اقرأ المزيد|المزيد)[.!؟]?$/.test(label)) vague++;
  });
  const broken: Evidence[] = [];
  const unverified: Evidence[] = [];
  for (const target of targets) {
    const destination = pages.get(aliases.get(target) ?? target);
    const status = destination?.input.status;
    if (status != null && status >= 400 && status < 500 && status !== 429) {
      if (broken.length < maxEvidence) broken.push(evidence(url, `${displayUrl(target)} → HTTP ${status}`, "a[href]"));
    } else if (!status || status < 200 || (status >= 300 && status < 400) || status === 429) {
      if (unverified.length < maxEvidence) unverified.push(evidence(url, displayUrl(target), "a[href]"));
    }
  }
  if (!targets.size) {
    record("SEO-HTTP-4XX-INTERNAL", url, outcome("not_applicable"));
    record("SEO-INTERNAL-LINK-ANCHOR-VAGUE", url, outcome("not_applicable"));
    return;
  }
  record("SEO-HTTP-4XX-INTERNAL", url, ...[
    ...(broken.length ? [outcome("observed", ...broken)] : []),
    ...(unverified.length ? [outcome("unknown", ...unverified)] : []),
    ...(!broken.length && !unverified.length ? [outcome("passed")] : []),
  ]);
  record("SEO-INTERNAL-LINK-ANCHOR-VAGUE", url, flag(vague > 0, evidence(url,
    `${vague} internal links with generic labels`, "a[href]"), "needs_review"));
}

function analyzeAlternates(page: Page, doc: Document, pages: Map<string, Page>, record: RecordResult) {
  const { url } = page;
  const { alternates, lang } = doc;
  const checked = [
    "AR-HREFLANG-INVALID", "AR-HREFLANG-SELF-REFERENCE-MISSING", "AR-HREFLANG-RECIPROCAL-MISSING",
  ] as const;
  if (!alternates.length) {
    for (const rule of checked) record(rule, url, outcome("not_applicable"));
    return;
  }
  const valid = new Map<string, Set<string>>();
  let invalid = 0;
  for (const alt of alternates) {
    if (!alt.url || !alt.lang) {
      invalid++;
      continue;
    }
    const urls = valid.get(alt.lang) ?? new Set<string>();
    urls.add(alt.url);
    valid.set(alt.lang, urls);
  }
  const conflicting = [...valid].filter(([, urls]) => urls.size > 1).map(([locale]) => locale);
  record("AR-HREFLANG-INVALID", url, flag(invalid > 0 || conflicting.length > 0, evidence(url,
    `${invalid} invalid language or URL declarations; conflicting locales: ${conflicting.join(", ") || "none"}`, alternateSelector)));

  const primary = primaryLanguage(lang);
  const hasSelf = [...valid].some(([locale, targets]) => primaryLanguage(locale) === primary && targets.has(url));
  const nonSelf = [...new Set([...valid.values()].flatMap(targets => [...targets]))].filter(target => target !== url);
  const selfReference = evidence(url, `No matching self-reference for ${displayUrl(url)}`, alternateSelector);
  record("AR-HREFLANG-SELF-REFERENCE-MISSING", url, !nonSelf.length
    ? outcome("not_applicable")
    : !lang ? outcome("unknown", evidence(url, "Primary language is unavailable", "html[lang]"))
      : flag(!hasSelf, selfReference, "needs_review"));

  const missing: Evidence[] = [];
  const unverified: Evidence[] = [];
  for (const target of nonSelf) {
    const other = pages.get(target);
    if (!other?.current || !usableStatus(other.input.status)) {
      if (unverified.length < maxEvidence) unverified.push(evidence(url, `${displayUrl(target)} has no usable HTML in the sample`, alternateSelector));
      continue;
    }
    const returns = other.current.alternates.some(link => link.url === url && link.lang &&
      (!primary || primaryLanguage(link.lang) === primary));
    if (!returns && missing.length < maxEvidence) missing.push(evidence(url, `${displayUrl(target)} lacks a matching return annotation in HTML`, alternateSelector));
  }
  record("AR-HREFLANG-RECIPROCAL-MISSING", url, ...[
    ...(missing.length ? [outcome("needs_review", ...missing)] : []),
    ...(unverified.length ? [outcome("unknown", ...unverified)] : []),
    ...(!missing.length && !unverified.length ? [outcome(nonSelf.length ? "passed" : "not_applicable")] : []),
  ]);
}

function analyzeMetadata(page: Page, doc: Document, record: RecordResult) {
  const { url } = page;
  const { $, lang } = doc;
  const title = $("head title");
  const description = $(descriptionSelector);
  for (const { selector, count, value, missing, empty } of [
    { selector: "head title", count: title.length, value: title.first().text(), missing: "SEO-TITLE-MISSING", empty: "SEO-TITLE-EMPTY" },
    { selector: descriptionSelector, count: description.length, value: description.first().attr("content"), missing: "SEO-DESCRIPTION-MISSING", empty: "SEO-DESCRIPTION-EMPTY" },
  ] as const) {
    record(missing, url, flag(!count, evidence(url, "Absent", selector)));
    record(empty, url, count ? flag(!value?.trim(), evidence(url, "Empty", selector)) : outcome("not_applicable"));
  }
  const titleLength = Array.from(title.first().text().trim()).length;
  for (const [id, outside] of [["SEO-TITLE-TOO-LONG", titleLength > 75], ["SEO-TITLE-TOO-SHORT", titleLength < 10]] as const) {
    record(id, url, titleLength
      ? flag(outside, evidence(url, `${titleLength} characters`, "head title"))
      : outcome("not_applicable"));
  }
  const h1 = $("h1");
  const headCount = evidence(url, `${h1.length} H1 elements, ${h1.filter((_, el) => !!$(el).text().trim()).length} nonempty`, "h1");
  record("SEO-H1-MISSING", url, flag(!h1.toArray().some(node => $(node).text().trim()), headCount));
  record("SEO-H1-MULTIPLE", url, flag(h1.length > 1, headCount));
  const headings = $("h1, h2, h3, h4, h5, h6").toArray().map(node => Number(node.tagName[1]));
  const skipped = headings.findIndex((level, index) => index > 0 && level > headings[index - 1] + 1);
  record("SEO-HEADING-HIERARCHY-ISSUE", url, headings.length
    ? flag(skipped >= 0, evidence(url, skipped >= 0 ? `H${headings[skipped - 1]} → H${headings[skipped]}` : "", "h1, h2, h3, h4, h5, h6"))
    : outcome("not_applicable"));
  record("SEO-LANG-MISSING-OR-INVALID", url, flag(!lang, evidence(url,
    $("html").attr("lang") ? "Invalid language tag" : "Attribute absent", "html[lang]")));
  const arabic = primaryLanguage(lang) === "ar";
  const direction = $("html").attr("dir")?.trim().toLowerCase();
  record("AR-DIR-MISMATCH", url, arabic
    ? flag(direction !== "rtl", evidence(url, direction === "ltr" || direction === "auto" ? direction : "No valid direction declared", "html[dir]"), "needs_review")
    : outcome("not_applicable"));
  const encoding = $("head meta[charset]").first().attr("charset")?.trim() ||
    $('head meta[http-equiv="content-type" i]').first().attr("content")?.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1];
  const replacement = /\uFFFD/.test(title.text()) || /\uFFFD/.test($("body").text());
  const encodingConcern = replacement || Boolean(encoding && !/^utf-8$/i.test(encoding));
  record("AR-ENCODING-ISSUE", url, arabic
    ? flag(encodingConcern, evidence(url, replacement ? "Unicode replacement character found" : "Non-UTF-8 charset declared"), "needs_review")
    : outcome("not_applicable"));
  record("SEO-CHARSET-MISSING", url, flag(!encoding, evidence(url, "No HTML encoding declaration", "head meta[charset]")));
  const meta = (selector: string) => !!$(selector).first().attr("content")?.trim();
  for (const [rule, selector] of [
    ["SEO-VIEWPORT-MISSING", 'head meta[name="viewport" i]'],
    ["SEO-TWITTER-METADATA-MISSING", 'head meta[name="twitter:card" i], head meta[property="twitter:card" i]'],
  ] as const) record(rule, url, flag(!meta(selector), evidence(url, "Missing or empty content", selector)));
  const ogTitle = 'head meta[property="og:title" i]';
  const ogDescription = 'head meta[property="og:description" i]';
  const missingOg = [ogTitle, ogDescription].filter(selector => !meta(selector));
  record("SEO-OPEN-GRAPH-MISSING", url, flag(missingOg.length > 0, evidence(url, "Missing or empty content", missingOg.join(", "))));
  const images = $("img");
  const missingAlt = images.filter((_, el) => $(el).attr("alt") === undefined).length;
  const missingDimensions = images.filter((_, el) =>
    ["width", "height"].some(attr => !/^[1-9]\d*$/.test($(el).attr(attr)?.trim() ?? ""))).length;
  for (const [rule, count, selector] of [
    ["SEO-ALT-MISSING-IMAGE", missingAlt, "img:not([alt])"],
    ["SEO-IMAGE-DIMENSIONS-MISSING", missingDimensions, "img"],
  ] as const) record(rule, url, images.length
    ? flag(count > 0, evidence(url, `${count} of ${images.length} images affected`, selector))
    : outcome("not_applicable"));
}

const eligibilityDependent = [
  "SEO-TITLE-MISSING", "SEO-TITLE-EMPTY", "SEO-TITLE-TOO-LONG", "SEO-TITLE-TOO-SHORT",
  "SEO-DESCRIPTION-MISSING", "SEO-DESCRIPTION-EMPTY", "SEO-H1-MISSING", "SEO-H1-MULTIPLE",
  "SEO-HEADING-HIERARCHY-ISSUE", "SEO-LANG-MISSING-OR-INVALID", "AR-DIR-MISMATCH", "AR-ENCODING-ISSUE",
  "SEO-CHARSET-MISSING", "SEO-VIEWPORT-MISSING", "SEO-OPEN-GRAPH-MISSING", "SEO-TWITTER-METADATA-MISSING",
  "SEO-ALT-MISSING-IMAGE", "SEO-IMAGE-DIMENSIONS-MISSING", "SEO-INTERNAL-LINK-ANCHOR-VAGUE",
  "SEO-HTTP-4XX-INTERNAL", "AR-HREFLANG-INVALID", "AR-HREFLANG-SELF-REFERENCE-MISSING", "AR-HREFLANG-RECIPROCAL-MISSING",
] as const satisfies RuleId[];

function analyzeDuplicates(pages: Page[], record: RecordResult) {
  for (const [rule, selector, attribute] of [
    ["SEO-TITLE-DUPLICATE", "head title", null],
    ["SEO-DESCRIPTION-DUPLICATE", descriptionSelector, "content"],
  ] as const) {
    const groups = new Map<string, string[]>();
    for (const page of pages) {
      const { url, current } = page;
      if (!usableStatus(page.input.status) || noindex(page)) {
        record(rule, url, outcome("not_applicable"));
        continue;
      }
      if (!current) {
        record(rule, url, outcome("unknown", evidence(url, "HTML was unavailable", selector)));
        continue;
      }
      if (current.canonicals.length && canonicalTarget(current) !== url) {
        record(rule, url, outcome("not_applicable"));
        continue;
      }
      const el = current.$(selector).first();
      const text = attribute ? el.attr(attribute) ?? "" : el.text();
      const normalized = text.normalize("NFC").replace(arabicMarks, "").replace(/\s+/g, " ").trim().toLowerCase();
      if (!normalized) {
        record(rule, url, outcome("not_applicable"));
        continue;
      }
      const key = JSON.stringify([new URL(url).origin, primaryLanguage(current.lang), normalized]);
      const group = groups.get(key) ?? [];
      group.push(url);
      groups.set(key, group);
    }
    const samples = new Map<string, number>();
    for (const group of groups.values()) {
      const origin = new URL(group[0]).origin;
      samples.set(origin, (samples.get(origin) ?? 0) + group.length);
    }
    for (const urls of groups.values()) {
      const size = samples.get(new URL(urls[0]).origin) ?? 0;
      for (const url of urls) {
        if (size < 2) record(rule, url, outcome("unknown", evidence(url, "No comparable metadata in the sample", selector)));
        else record(rule, url, flag(urls.length > 1, evidence(url,
          `Shared by ${urls.length} sampled pages; example: ${displayUrl(urls.find(other => other !== url) ?? url)}`, selector)));
      }
    }
  }
}

export function auditV2Technical(inputs: AuditV2PageInput[]): AuditV2Check[] {
  const pages = new Map<string, Page>();
  const redirectTraces = new Map<string, string[][]>();
  const aliasCandidates = new Map<string, Set<string>>();
  const redirectSources = new Set<string>();
  for (const input of inputs) {
    const url = webUrl(input.url);
    if (!url) continue;
    const page = inspect(input, url);
    const existing = pages.get(url);
    if (!existing || (!existing.current && page.current)) pages.set(url, page);
    if (input.redirectChain) {
      const traces = redirectTraces.get(url) ?? [];
      traces.push(page.redirects);
      redirectTraces.set(url, traces);
    }
    const loop = new Set(page.redirects).size !== page.redirects.length;
    for (const source of page.redirects.slice(0, -1)) {
      redirectSources.add(source);
      if (loop) continue;
      const destinations = aliasCandidates.get(source) ?? new Set<string>();
      destinations.add(url);
      aliasCandidates.set(source, destinations);
    }
  }
  const sorted = [...pages.values()].sort((a, b) => a.url < b.url ? -1 : Number(a.url > b.url));
  const aliases = new Map<string, string>();
  for (const [source, destinations] of aliasCandidates) {
    const [destination] = destinations;
    if (destinations.size === 1) aliases.set(source, destination);
  }

  const byRule = new Map<RuleId, Map<Status, { urls: Set<string>; evidence: Evidence[] }>>();
  const record: RecordResult = (rule, url, ...results) => {
    const entries = byRule.get(rule) ?? new Map();
    for (const { status, evidence } of results) {
      const entry = entries.get(status) ?? { urls: new Set<string>(), evidence: [] };
      entry.urls.add(url);
      entry.evidence.push(...evidence.slice(0, maxEvidence - entry.evidence.length));
      entries.set(status, entry);
    }
    byRule.set(rule, entries);
  };
  for (const page of sorted) {
    const { current, input, url } = page;
    analyzeHttp(page, record);
    analyzeRedirects(url, redirectTraces.get(url) ?? [], record);
    if (usableStatus(input.status)) {
      analyzeIndexing(page, pages, redirectSources, record);
      analyzeParameters(page, current, pages, record);
    }
    if (!usableStatus(input.status) || !current) {
      for (const rule of eligibilityDependent) record(rule, url, usableStatus(input.status)
        ? outcome("unknown", evidence(url, "HTML was unavailable"))
        : outcome("not_applicable"));
    } else {
      analyzeMetadata(page, current, record);
      analyzeLinks(page, current, pages, aliases, record);
      analyzeAlternates(page, current, pages, record);
    }
  }
  analyzeDuplicates(sorted, record);
  const checks: AuditV2Check[] = [];
  for (const [id, outcomes] of byRule) {
    const rule = rules[id];
    const eligibleUrls = [...new Set(["observed", "needs_review", "passed"].flatMap(status =>
      [...(outcomes.get(status as Status)?.urls ?? [])]))].sort();
    for (const [status, entry] of outcomes) {
      const issue = status === "observed" || status === "needs_review";
      checks.push({
        ...rule,
        ruleId: id,
        description: rule.title,
        ruleVersion: auditV2RuleVersion,
        dedupeKey: id,
        scope: "url",
        status,
        eligibleUrls: status === "unknown" || status === "not_applicable" ? [] : eligibleUrls,
        affectedUrls: issue ? [...entry.urls] : [],
        evidence: entry.evidence,
        confidence: status === "needs_review" ? 0.5 : status === "unknown" || status === "not_applicable" ? 0 : 1,
      });
    }
  }
  return checks;
}
