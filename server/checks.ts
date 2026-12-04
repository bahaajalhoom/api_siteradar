import { checkArabicHtml } from "./arabic-checks.ts";
import { checkSchemaConflicts, checkSearchMarkup } from "./search-markup-checks.ts";
import { load } from "cheerio";
import { createHash } from "node:crypto";
import type { AuditPage, Finding, PositiveSignal, Category, Severity } from "../lib/types.ts";
export function analyzeHtml(html: string, url: string, status: number, robotsHeader: string | string[] = "") {
  const $ = load(html);
  const findings: Finding[] = [];
  const positives: PositiveSignal[] = [];
  const title = $("title").first().text().trim();
  const description =
    $('meta[name="description" i]').attr("content")?.trim() ?? "";
  const h1 = $("h1")
    .map((_, e) => $(e).text().trim())
    .get();
  const canonical = $('link[rel="canonical"]').attr("href") ?? "";
  const robots = $('meta[name="robots" i], meta[name="googlebot" i]').toArray()
    .map(meta => $(meta).attr("content") ?? "").filter(Boolean).join(", ");
  const headerFields = Array.isArray(robotsHeader) ? robotsHeader : [robotsHeader];
  const hasNoindex = (value: string) => /(?:^|,)\s*(?:noindex|none)\s*(?:,|$)/i.test(value);
  const headerNoindex = headerFields.some(field => {
    let applies = true;
    return field.split(",").some(value => {
      const token = value.trim();
      const scope = /^(\*|[a-z][a-z0-9_-]*):\s*([a-z][a-z-]*)\s*$/i.exec(token);
      if (scope) {
        applies = ["googlebot", "*"].includes(scope[1].toLowerCase());
        return applies && hasNoindex(scope[2]);
      }
      return applies && hasNoindex(token);
    });
  });
  const noindex = hasNoindex(robots) || headerNoindex;
  const robotsEvidence = [robots && `robots meta: ${robots}`, headerNoindex && `X-Robots-Tag: ${headerFields.join(", ")}`]
    .filter(Boolean).join("\n");
  const pagination = $('head link[rel~="prev" i], head link[rel~="next" i]').toArray().flatMap(tag =>
    ($(tag).attr("rel") ?? "").toLowerCase().split(/\s+/).flatMap(rel => rel === "prev" || rel === "next"
      ? [{ rel, href: $(tag).attr("href") ?? "" }] : []));
  const add = (
    rule: string,
    name: string,
    category: Category,
    severity: Severity,
    evidence: string,
    recommendation: string,
    kind: Finding["kind"] = "Observed",
  ) =>
    findings.push({
      id: crypto.randomUUID(),
      rule,
      title: name,
      category,
      severity,
      pages: [url],
      evidence: evidence.slice(0, 1500),
      recommendation,
      effort: "15–45 min",
      kind,
    });
  const addPositive = (
    rule: string,
    title: string,
    category: Category,
    evidence: string,
  ) =>
    positives.push({
      id: crypto.randomUUID(),
      rule,
      title,
      category,
      pages: [url],
      evidence: evidence.slice(0, 1000),
    });
  if (status >= 200 && status < 300)
    addPositive("TECH-HTTP-001", "Page responded successfully", "Technical", `GET ${url} → HTTP ${status}`);
  if (status < 200 || status >= 300)
    add(
      "SEO-HTTP-001",
      "Page returned an unsuccessful HTTP status",
      "Technical",
      "High",
      `GET ${url} → HTTP ${status}`,
      "Fix the underlying route or server response and update internal links.",
    );
  if (!title)
    add(
      "SEO-META-001",
      "Page is missing a title",
      "SEO",
      "High",
      "No nonempty <title> was found.",
      "Add a unique title that describes the visible page content.",
    );
  else addPositive("SEO-META-001", "Page has a descriptive title", "SEO", `<title>${title}</title>`);
  if (!description)
    add(
      "SEO-META-003",
      "Page is missing a meta description",
      "SEO",
      "Medium",
      'No nonempty meta[name="description"] was found.',
      "Add a unique, factual summary of this page.",
    );
  else addPositive("SEO-META-003", "Page has a meta description", "SEO", `meta description: ${description}`);
  if (h1.length !== 1)
    add(
      "SEO-HEAD-001",
      h1.length
        ? "Page has multiple primary headings"
        : "Page is missing a primary heading",
      "SEO",
      "Medium",
      `Found ${h1.length} H1 elements.`,
      "Use one clear primary heading and a logical heading hierarchy.",
    );
  else addPositive("SEO-HEAD-001", "Page has one primary heading", "SEO", `H1: ${h1[0]}`);
  if (!canonical)
    add(
      "SEO-CAN-001",
      "Page has no declared canonical URL",
      "Technical",
      "Low",
      'No link[rel="canonical"] was found.',
      "Review duplicate URL variants and declare the preferred absolute URL when appropriate.",
    );
  else addPositive("SEO-CAN-001", "Page declares a canonical URL", "SEO", `canonical: ${canonical}`);
  if (noindex)
    add(
      "SEO-INDEX-001",
      "Page asks search engines not to index it",
      "SEO",
      "High",
      robotsEvidence,
      "Review whether this exclusion is intentional before removing noindex.",
      "Needs review",
    );
  else addPositive("SEO-INDEX-001", "Page is not marked noindex", "SEO", robots ? `robots meta: ${robots}` : "No noindex directive was observed.");
  const missingAlt = $("img:not([alt])").length;
  if (missingAlt)
    add(
      "A11Y-ALT-001",
      "Images are missing alternative text",
      "Accessibility",
      "Medium",
      `${missingAlt} image elements have no alt attribute.`,
      "Add descriptive alternative text to informative images and empty alt to decorative images.",
    );
  if (!$("html").attr("lang"))
    add(
      "A11Y-LANG-001",
      "Document language is not declared",
      "Accessibility",
      "Medium",
      "The html element has no lang attribute.",
      "Set the correct BCP 47 language on the html element.",
    );
  if (!$('meta[name="viewport"]').length)
    add(
      "TECH-VIEWPORT-001",
      "Mobile viewport is not configured",
      "Technical",
      "Medium",
      "No viewport meta element was found.",
      "Add width=device-width, initial-scale=1 without restricting zoom.",
    );
  else addPositive("TECH-VIEWPORT-001", "Mobile viewport is configured", "Technical", "A viewport meta element was observed.");
  const schema: string[] = [];
  const schemaNodes: unknown[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).text());
      const nodes = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray(parsed["@graph"])
          ? parsed["@graph"]
          : [parsed];
      for (const node of nodes) {
        schemaNodes.push(node);
        if (node?.["@type"])
          schema.push(
            ...[node["@type"]]
              .flat()
              .filter((v): v is string => typeof v === "string"),
          );
      }
    } catch {
      add(
        "SEO-SCHEMA-001",
        "Structured data contains invalid JSON",
        "SEO",
        "Medium",
        "A JSON-LD block could not be parsed.",
        "Fix JSON syntax and validate the structured data against visible content.",
      );
    }
  });
  if (status >= 200 && status < 300) {
    checkSearchMarkup($, url, add);
    checkSchemaConflicts(schemaNodes, add);
    const snippetOptOut = /^(?:nosnippet|max-snippet\s*:\s*0)$/i;
    const snippetEvidence = $('meta[name="robots" i], meta[name="googlebot" i]').toArray()
      .flatMap(tag => ($(tag).attr("content") ?? "").split(",").map(part => part.trim())
        .filter(part => snippetOptOut.test(part)).map(part => `meta ${$(tag).attr("name")}: ${part}`));
    for (const field of headerFields) {
      let agent = "*";
      for (const part of field.split(",")) {
        let directive = part.trim();
        const scope = /^([a-z0-9_*-]+):\s*(.*)$/i.exec(directive);
        if (scope && !/^(?:max-snippet|max-video-preview|max-image-preview|unavailable_after)$/i.test(scope[1])) {
          agent = scope[1].toLowerCase();
          directive = scope[2].trim();
        }
        if ((agent === "*" || agent === "googlebot") && snippetOptOut.test(directive)) {
          snippetEvidence.push(`X-Robots-Tag (${agent}): ${directive}`);
        }
      }
    }
    if (snippetEvidence.length) {
      add("AIO-GOOGLE-SNIPPET-001", "Google snippets are disabled for this page", "AIO", "Medium",
        [...new Set(snippetEvidence)].join("\n"),
        "If this page is intended to appear with snippets, review these directives in the HTML and response headers. Preserve intentional opt-outs. After a change, use Search Console to verify indexing and snippet eligibility; this does not guarantee AI Overview placement.",
        "Needs review");
    }
    const excludedContent = "nav, aside, footer, script, style, template, [hidden], [aria-hidden=true i], [inert]";
    const landmarks = "main, [role=main], article";
    const mainContent = $(landmarks).filter((_, tag) =>
      !$(tag).closest(excludedContent).length && !$(tag).parents(landmarks).length).clone();
    mainContent.find(excludedContent).remove();
    const clean = (value: string) => value.replace(/\s+/g, " ").trim();
    const questions = mainContent.find("h2, h3, h4, details > summary:first-child").filter((_, tag) =>
      /[?؟]$/.test(clean($(tag).text())));
    const answerBlocks = "p,li,dd,td,pre";
    const unanswered = questions.filter((_, tag) => {
      for (const sibling of $(tag).nextAll().slice(0, 6).toArray()) {
        const block = $(sibling);
        if (block.is("h1,h2,h3,h4,h5,h6") || block.find("h1,h2,h3,h4,h5,h6").length) break;
        const candidates = block.is(answerBlocks) ? block : block.find(answerBlocks);
        if (candidates.toArray().some(node => {
          const text = $(node).clone();
          text.find("a,button,[role=button]").remove();
          return /\p{L}/u.test(clean(text.text()));
        })) return false;
      }
      return true;
    }).slice(0, 5);
    if (unanswered.length) {
      add("AEO-ANSWER-001", "Questions may be missing nearby answer text", "AEO", "Low",
        unanswered.map((_, tag) => clean($(tag).text())).get().join("\n"),
        "Put a concise, factual answer directly below each listed question, followed by detail if needed.", "Needs review");
    } else if (questions.length) {
      addPositive("AEO-ANSWER-001", "Questions have nearby answer-shaped text", "AEO", `${questions.length} questions followed by text blocks; relevance and accuracy were not verified.`);
    }
    const quotes = mainContent.find("blockquote").filter((_, tag) => Boolean(clean($(tag).text())));
    const unattributed = quotes.filter((_, tag) => {
      const quote = $(tag);
      const caption = quote.closest("figure").children("figcaption");
      const source = clean(quote.attr("cite") ?? "");
      const sourceUrl = source && URL.canParse(source, url) ? new URL(source, url) : null;
      const hasSource = sourceUrl && /^https?:$/.test(sourceUrl.protocol) && !sourceUrl.username && !sourceUrl.password;
      return !hasSource &&
        !clean(quote.find("cite").add(caption).add(quote.next("cite")).text()) &&
        !caption.find("a[href]").length;
    }).slice(0, 5);
    if (unattributed.length) {
      add("AIO-CITATION-001", "Quotations may be missing attribution", "AIO", "Low",
        unattributed.map((_, tag) => clean($(tag).text()).slice(0, 180)).get().join("\n"),
        "Verify each quotation and add a visible source name and an original-source link when available. Do not invent sources.", "Needs review");
    } else if (quotes.length) {
      addPositive("AIO-CITATION-001", "Quotation attribution markers detected", "AIO", `${quotes.length} quotations with attribution markers; sources were not verified.`);
    }
  }
  if (!schema.length)
    add(
      "GEO-SCHEMA-001",
      "No structured entities were detected",
      "GEO readiness",
      "Low",
      "No valid JSON-LD @type was found in the fetched HTML.",
      "Review whether Organization, Article, or Product schema fits the visible content.",
      "Needs review",
    );
  else addPositive("GEO-SCHEMA-001", "Structured entities were detected", "GEO readiness", `JSON-LD types: ${schema.join(", ")}`);
  if (!$("h2").length)
    add(
      "GEO-STRUCTURE-001",
      "Content has no secondary headings",
      "GEO readiness",
      "Low",
      "No H2 sections were found in the fetched HTML.",
      "Review whether concise, answerable sections would help readers.",
      "Needs review",
    );
  else addPositive("GEO-STRUCTURE-001", "Content has secondary headings", "GEO readiness", `Found ${$("h2").length} H2 sections.`);
  const links = $("a[href]")
    .map((_, el) => $(el).attr("href") ?? "")
    .get();
  $("script,style,noscript").remove();
  const text = $("body").text().replace(/\s+/g, " ").trim();
  if (status >= 200 && status < 300) checkArabicHtml($, title, text, url, canonical, add);
  const main = $("main, [role=main]").first().clone();
  main.find("nav, footer, aside, [hidden]").remove();
  const mainText = main.text().normalize("NFC").replace(/\s+/g, " ").trim();
  const contentFingerprint = mainText.length >= 200 ? createHash("sha256").update(mainText).digest("hex") : null;
  const arabicText = mainText.replace(/[\u0640\u064B-\u065F\u0670]/g, "");
  const arabicFingerprint = contentFingerprint && (arabicText.match(/\p{Script=Arabic}/gu)?.length ?? 0) >= 120
    ? createHash("sha256").update(arabicText).digest("hex") : null;
  const page: AuditPage = {
    url,
    status,
    title: title.slice(0, 300),
    description: description.slice(0, 500),
    h1: h1.map((x) => x.slice(0, 300)),
    canonical,
    words: text ? text.split(/\s+/).length : 0,
    issues: findings.length,
    indexable: status >= 200 && status < 300 && !noindex,
    schema,
  };
  return { page, findings, positives, links, pagination, contentFingerprint, arabicFingerprint, content: ($('main').text().replace(/\s+/g, ' ').trim() || text).slice(0, 2400) };
}
export function scoreCategory(
  findings: Finding[],
  category: Category,
  pageCount: number,
) {
  if (!pageCount) return null;
  const weights: Record<Severity, number> = {
    Critical: 25,
    High: 14,
    Medium: 7,
    Low: 3,
  };
  return Math.max(
    0,
    Math.round(
      100 -
        findings
          .filter((f) => f.category === category && !f.rule.startsWith('AI-'))
          .reduce((sum, f) => sum + weights[f.severity] *
            (/^(SEO-(ROBOTS|SITEMAP)|GEO-(DISCOVERY|ROBOTS))/.test(f.rule) ? pageCount : f.pages.length), 0) / pageCount,
    ),
  );
}
