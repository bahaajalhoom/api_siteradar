import { load, type CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { auditV2RuleVersion, type AuditV2Category, type AuditV2Check, type AuditV2PageInput } from "../lib/audit-v2.ts";

type Evidence = AuditV2Check["evidence"][number];
type Status = AuditV2Check["status"];
type Rule = {
  category: AuditV2Category;
  title: string;
  recommendation: string;
  severity?: AuditV2Check["severity"];
  rootCauseGroup?: string;
  scope?: AuditV2Check["scope"];
};

const rules = {
  "CONTENT-THIN-CANDIDATE": { category: "content", title: "Short main content needs review", severity: "low", recommendation: "Check whether this page completes its intended task. Add missing information only where it helps users." },
  "CONTENT-DUPLICATE-EXACT": { category: "content", title: "Identical normalized main content", severity: "medium", rootCauseGroup: "main-content-duplication", recommendation: "Compare the affected pages and consolidate duplicated pages where their purpose and language match." },
  "CONTENT-DUPLICATE-NEAR": { category: "content", title: "Main content is highly similar", severity: "medium", rootCauseGroup: "main-content-duplication", recommendation: "Compare the affected pages and review whether each offers enough distinct value for its intended audience." },
  "CONTENT-PAGE-CLASSIFICATION": { category: "content", title: "Page type and search intent", recommendation: "Confirm the inferred page type and intent against the page purpose and audience." },
  "CONTENT-QUALITY-REVIEW": { category: "content", title: "Content quality requires semantic review", recommendation: "Review the page for intent satisfaction, originality, evidence, clarity and usefulness." },
  "AEO-QUESTION-DATA": { category: "aeo", title: "Question data", recommendation: "Review user questions or query data when relevant to the page purpose." },
  "AEO-QUESTION-UNANSWERED": { category: "aeo", title: "Question has no adjacent answer text", severity: "medium", rootCauseGroup: "aeo-answer-quality", recommendation: "Place an answer directly after the question or link to a clearly identified answer." },
  "AEO-ANSWER-VAGUE": { category: "aeo", title: "Adjacent answer may lack detail", severity: "low", rootCauseGroup: "aeo-answer-quality", recommendation: "Review the adjacent text and add a direct, specific answer where needed." },
  "AEO-ANSWER-LOW-RELEVANCE": { category: "aeo", title: "Adjacent answer may be unrelated", severity: "medium", rootCauseGroup: "aeo-answer-quality", recommendation: "Check that the first paragraph directly addresses the question, including any key entity or action." },
  "AEO-ANSWER-QUALITY": { category: "aeo", title: "Answer quality requires semantic review", recommendation: "Review directness, completeness, relevance, evidence and consistency for the detected questions." },
  "AEO-FAQ-MARKUP-MISMATCH": { category: "aeo", title: "FAQ markup and visible question-answer pairs", severity: "medium", recommendation: "Align the marked-up questions and answers with the visible FAQ, including expanded accordion content." },
  "GEO-SCHEMA-INVALID": { category: "geo", title: "JSON-LD structure and syntax", severity: "medium", recommendation: "Fix the JSON-LD script and validate its top-level object or array and any @graph entries." },
  "GEO-SCHEMA-REQUIRED-PROPERTY": { category: "geo", title: "Recognized schema type needs field review", severity: "low", recommendation: "Review the indicated fields against the schema type and the visible page." },
  "GEO-SCHEMA-DUPLICATE-CONFLICT": { category: "geo", title: "Structured entity ID has inconsistent names", severity: "medium", recommendation: "Review names assigned to the same ID and document intentional language variants." },
  "GEO-SCHEMA-VISIBLE-CONTENT-MISMATCH": { category: "geo", title: "Structured content name was not found in visible copy", severity: "low", recommendation: "Check that the marked-up name matches the visible product, article or page name." },
  "GEO-READINESS-REVIEW": { category: "geo", title: "GEO readiness requires semantic review", recommendation: "Review entity clarity, cross-page facts and how easily readers can extract useful information." },
  "GEO-LLMS-TXT-OPTIONAL-MISSING": { category: "geo", title: "Optional llms.txt availability", scope: "site", recommendation: "Consider documenting key content with an llms.txt file only if it serves a clear purpose." },
  "GEO-LLMS-TXT-FORMAT": { category: "geo", title: "Optional llms.txt format", scope: "site", recommendation: "Use Markdown with a descriptive H1 and links to useful pages." },
  "GEO-LLMS-TXT-PLACEHOLDER": { category: "geo", title: "Template text in optional llms.txt", scope: "site", recommendation: "Replace template text with a description and links specific to the site." },
  "GEO-LLMS-TXT-BROKEN-LINK": { category: "geo", title: "Link targets in optional llms.txt", scope: "site", recommendation: "Update or remove links with a confirmed missing destination." },
  "AIO-CITATION-MISSING-SOURCE": { category: "aio", title: "Citation lacks a source link", severity: "low", recommendation: "Attach a usable source URL to the quote or attribution so readers can verify it." },
  "AIO-CITATION-BROKEN-SOURCE": { category: "aio", title: "Crawl status of citation source links", severity: "medium", recommendation: "Replace confirmed missing source links with live URLs for the cited material." },
  "AIO-CITATION-CLAIM-MISMATCH": { category: "aio", title: "Citation support requires source review", recommendation: "Read the cited source and verify that it directly supports the claim." },
} satisfies Record<string, Rule>;
type RuleId = keyof typeof rules;
function groupBy<T, K>(values: Iterable<T>, keyFor: (value: T) => K) {
  const groups = new Map<K, T[]>();
  for (const value of values) {
    const key = keyFor(value);
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  return groups;
}
type Result = { ruleId: RuleId; status: Status; url: string; evidence: Evidence };
type RecordResult = (ruleId: RuleId, status: Status, url: string, evidence: Omit<Evidence, "url">) => void;

const questionSelector = "h1,h2,h3,h4,h5,h6,summary,dt";
const answerBoundary = questionSelector + ",details";
const space = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();
const normalize = (value: string) => space(value.replace(/[\u0610-\u061a\u0640\u064b-\u065f\u0670\u06d6-\u06ed]/gu, mark =>
  mark === "\u0640" || /\p{M}/u.test(mark) ? "" : mark,
));
const comparable = (value: string) => normalize(value).toLowerCase();
const words = (value: string) => comparable(value).match(/[\p{L}\p{N}]+/gu) ?? [];
const distinct = (values: string[]) => [...new Set(values)].sort();

function webUrl(value: string | undefined, base?: string) {
  if (!value?.trim()) return null;
  try {
    const parsed = new URL(value, base);
    return /^(?:http|https):$/.test(parsed.protocol) && !parsed.username && !parsed.password ? parsed : null;
  } catch {
    return null;
  }
}

function pageKey(value: string) {
  const parsed = webUrl(value);
  if (!parsed) return null;
  parsed.hash = "";
  return parsed.href;
}

function evidenceTarget(value: string) {
  const parsed = webUrl(value);
  return parsed ? parsed.origin + parsed.pathname : "[invalid URL]";
}

function summarize(results: Result[]): AuditV2Check[] {
  const byRule = groupBy(results, result => result.ruleId);
  return [...byRule].flatMap(([ruleId, rows]) => {
    const rule: Rule = rules[ruleId];
    const eligibleUrls = distinct(rows.filter(row => row.status !== "unknown" && row.status !== "not_applicable").map(row => row.url));
    return [...groupBy(rows, row => row.status)].map(([status, matches]): AuditV2Check => ({
      ruleId,
      category: rule.category,
      title: rule.title,
      description: matches.length === 1 ? matches[0].evidence.observedValue ?? rule.title : rule.title,
      // Passing an HTML signal provides a denominator without asserting category quality.
      severity: status === "observed" || status === "needs_review" ? rule.severity ?? "notice" : "notice",
      status,
      scope: rule.scope ?? "url",
      eligibleUrls,
      affectedUrls: status === "passed" ? [] : distinct(matches.map(row => row.url)),
      evidence: matches.slice(0, 12).map(row => row.evidence),
      impact: rule.category === "geo" ? "ai_discovery" : "content",
      confidence: status === "needs_review" ? 0.45 : status === "unknown" || status === "not_applicable" ? 0 : 0.95,
      recommendation: rule.recommendation,
      estimatedEffort: rule.severity ? "medium" : "unknown",
      dedupeKey: ruleId + ":" + status,
      rootCauseGroup: rule.rootCauseGroup,
      ruleVersion: auditV2RuleVersion,
      source: rule.scope === "site" ? "Crawl · discovery file" : "Crawl · HTML and observed HTTP",
    }));
  });
}

type Node = Record<string, unknown>;
const isObject = (value: unknown): value is Node => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown) => typeof value === "string" ? value : "";
const list = (value: unknown): unknown[] => value == null ? [] : Array.isArray(value) ? value : [value];
const types = (node: Node) => list(node["@type"]).map(str).map(name => name.replace(/^https?:\/\/schema\.org\//i, "").replace(/^schema:/i, ""));

const plain = (value: unknown) => space(load(str(value), {}, false).root().text());
const schemaSelector = 'script[type="application/ld+json" i]';

function readSchema($: CheerioAPI) {
  const nodes: Node[] = [];
  let invalid = 0;
  for (const script of $(schemaSelector).toArray()) {
    try {
      const value: unknown = JSON.parse($(script).text().trim().replace(/^\uFEFF/u, ""));
      const roots = list(value);
      if (!roots.length || roots.some(root => !isObject(root))) {
        invalid++;
        continue;
      }
      const pending = [...roots];
      while (pending.length) {
        const node = pending.pop();
        if (!isObject(node)) continue;
        nodes.push(node);
        for (const [key, child] of Object.entries(node)) {
          if (key === "@context") continue;
          const entries = list(child);
          if (key === "@graph" && !(Array.isArray(child) && child.every(isObject))) invalid++;
          for (const entry of entries) if (isObject(entry)) pending.push(entry);
        }
      }
    } catch {
      invalid++;
    }
  }
  return { nodes, invalid, scripts: $(schemaSelector).length };
}

function textWithSpaces($: CheerioAPI, nodes: AnyNode[]) {
  return space(nodes.map(node => $(node).prop("innerText") ?? $(node).text()).join(" "));
}

function nearbyAnswer($: CheerioAPI, node: AnyNode) {
  const answer: string[] = [];
  let anchor = $(node);
  for (let depth = 0; depth < 3; depth++) {
    for (const sibling of anchor.nextAll().toArray()) {
      const block = $(sibling);
      if (block.is(answerBoundary) || block.find(answerBoundary).length) return space(answer.join(" "));
      const text = textWithSpaces($, [sibling]);
      if (text) answer.push(text);
      if (answer.length >= 3 || answer.join(" ").length >= 1200) return space(answer.join(" "));
    }
    if (answer.length || anchor.is("summary,dt") || anchor.parent().is("main,article,section,details,body,dl")) break;
    anchor = anchor.parent();
  }
  return space(answer.join(" "));
}

const questionStart = /^(?:what|why|when|where|who|which|how|هل|كيف|متى|أين|ماذا|لماذا|ما|من)\s/iu;
const questionStopWords = new Set("what which when where who why how the a an is are can could do does did you your my i me should would to on of in هل كيف متى أين ماذا لماذا ما من هو هي على في الى إلى أستطيع".split(" "));
const vagueAnswer = /^(?:it depends|contact (?:us|support)|learn more|click here|يعتمد ذلك|تواصل معنا)(?:[.!؟،,…]|\s|$)/iu;

function auditQuestions($: CheerioAPI, url: string, nodes: Node[], record: RecordResult) {
  const pairs = $(questionSelector).toArray().map(node => ({
    question: textWithSpaces($, [node]),
    answer: nearbyAnswer($, node),
  })).filter(pair => pair.question);
  const faqNodes = nodes.filter(node => types(node).includes("FAQPage"));
  const definitions = new Map<string, Node>();
  for (const node of nodes) {
    const id = webUrl(str(node["@id"]), url)?.href;
    if (id && types(node).some(Boolean) && !definitions.has(id)) definitions.set(id, node);
  }
  function resolve(value: unknown) {
    if (!isObject(value)) return null;
    const id = webUrl(str(value["@id"]), url)?.href;
    return id && !types(value).some(Boolean) ? definitions.get(id) ?? value : value;
  }
  const faqItems = faqNodes.flatMap(node => list(node.mainEntity).map(resolve));
  const unmatched = faqItems.filter(item => {
    if (!isObject(item) || !types(item).includes("Question")) return true;
    const question = comparable(plain(item.name));
    const answers = list(item.acceptedAnswer).map(resolve).filter(isObject).map(answer => comparable(plain(answer.text)));
    return !question || !answers.length || answers.some(answer =>
      !answer || !pairs.some(pair => comparable(pair.question) === question && comparable(pair.answer).includes(answer)));
  }).length;
  const faqIssueCount = unmatched + faqNodes.filter(node => list(node.mainEntity).length === 0).length;
  record("AEO-FAQ-MARKUP-MISMATCH", !faqNodes.length ? "not_applicable" : faqIssueCount ? "needs_review" : "passed", url, {
    selector: schemaSelector,
    observedValue: faqNodes.length ? String(faqIssueCount) + " FAQ entries without matching visible question and answer" : "No FAQPage markup",
  });

  const faqQuestions = new Set(faqItems.filter(isObject).map(item => comparable(plain(item.name))));
  const questions = pairs.filter(pair => /[?؟]\s*$/u.test(pair.question) || questionStart.test(pair.question) ||
    faqQuestions.has(comparable(pair.question)));
  record("AEO-QUESTION-DATA", questions.length ? "passed" : "unknown", url, {
    observedValue: String(questions.length) + " candidate questions identified in the visible HTML",
  });
  if (!questions.length) return {candidates:0, missingNearby:0, vagueCandidates:0};
  const counts = { absent: 0, vague: 0, unrelated: 0 };
  let relevanceEligible = 0;
  for (const { question, answer } of questions) {
    const answerWords = new Set(words(answer));
    const keyTerms = words(question).filter(word => word.length >= 3 && !questionStopWords.has(word));
    if (!answer) {
      counts.absent++;
    } else if (answerWords.size < 2 || vagueAnswer.test(answer)) {
      counts.vague++;
    } else if (keyTerms.length >= 2) {
      relevanceEligible++;
      if (!keyTerms.some(word => answerWords.has(word))) counts.unrelated++;
    }
  }
  record("AEO-QUESTION-UNANSWERED", counts.absent ? "observed" : "passed", url, {
    selector: questionSelector, observedValue: String(counts.absent) + " of " + questions.length + " questions without adjacent answer text",
  });
  if (counts.absent < questions.length) record("AEO-ANSWER-VAGUE", counts.vague ? "needs_review" : "passed", url, {
    selector: questionSelector, observedValue: String(counts.vague) + " questions with one-word or generic adjacent text",
  });
  if (relevanceEligible) record("AEO-ANSWER-LOW-RELEVANCE", counts.unrelated ? "needs_review" : "passed", url, {
    selector: questionSelector, observedValue: String(counts.unrelated) + " adjacent answers share no key terms with their question",
  });
  record("AEO-ANSWER-QUALITY", "unknown", url, { observedValue: "Semantic quality of " + questions.length + " candidate answers was not assessed by the HTML rule" });
  return {candidates:questions.length, missingNearby:counts.absent, vagueCandidates:counts.vague};
}

const namedTypes = new Set(["Product", "Article", "NewsArticle", "BlogPosting", "WebPage"]);
const requiredFields: Record<string, string[][]> = {
  Product: [["name"]],
  Article: [["headline", "name"]],
  NewsArticle: [["headline", "name"]],
  BlogPosting: [["headline", "name"]],
  Organization: [["name", "legalName"]],
  LocalBusiness: [["name", "legalName"]],
};

function auditSchema(
  $: CheerioAPI,
  url: string,
  schema: ReturnType<typeof readSchema>,
  names: Map<string, { url: string; name: string }[]>,
  record: RecordResult,
) {
  record("GEO-SCHEMA-INVALID", !schema.scripts ? "not_applicable" : schema.invalid ? "observed" : "passed", url, {
    selector: schemaSelector, observedValue: schema.scripts ? String(schema.invalid) + " JSON-LD syntax or structure errors" : "No JSON-LD scripts",
  });
  let namedEntities = 0;
  let recognizedFields = 0;
  const body = comparable(textWithSpaces($, $("body").children().toArray()));
  const missing = new Set<string>();
  let invisible = 0;
  const lang = $("html").attr("lang")?.trim().toLowerCase().split("-")[0] ?? "";
  for (const node of schema.nodes) {
    const nodeTypes = types(node);
    const name = comparable(str(node.headline) || str(node.name));
    for (const type of nodeTypes) {
      if (!Object.hasOwn(requiredFields, type)) continue;
      for (const alternatives of requiredFields[type]) {
        recognizedFields++;
        if (!alternatives.some(field => list(node[field]).some(value => typeof value === "string" ? !!value.trim() : isObject(value)))) {
          missing.add(type + " " + alternatives.join(" or "));
        }
      }
    }
    if (name && nodeTypes.some(type => namedTypes.has(type))) {
      namedEntities++;
      if (!body.includes(name)) invisible++;
    }
    const id = webUrl(str(node["@id"]), url);
    if (!id || !name) continue;
    const key = id.href + "\n" + lang;
    const matches = names.get(key) ?? [];
    matches.push({ url, name });
    names.set(key, matches);
  }
  if (recognizedFields) record("GEO-SCHEMA-REQUIRED-PROPERTY", missing.size ? "needs_review" : "passed", url, {
    selector: schemaSelector, observedValue: missing.size ? distinct([...missing]).join(", ") : "The selected identity fields were found",
  });
  if (namedEntities) record("GEO-SCHEMA-VISIBLE-CONTENT-MISMATCH", invisible ? "needs_review" : "passed", url, {
    selector: schemaSelector, observedValue: String(invisible) + " of " + namedEntities + " structured names not matched in visible HTML",
  });
  record("GEO-READINESS-REVIEW", "unknown", url, { observedValue: "Semantic readiness including entity clarity and extractability was not assessed" });
}

function crawlLinkStatus(
  targets: string[],
  responses: Map<string, AuditV2PageInput>,
) {
  const statuses = targets.map(target => responses.get(target)?.status);
  const broken = targets.filter((_, index) => statuses[index] === 404 || statuses[index] === 410);
  if (broken.length) return { status: "observed" as const, value: "HTTP 404 or 410 at " + broken.slice(0, 3).map(evidenceTarget).join(", ") };
  if (statuses.some(status => status == null || status < 200 || status >= 300)) {
    return { status: "unknown" as const, value: "At least one link has no successful or confirmed missing crawl response" };
  }
  return { status: "passed" as const, value: String(targets.length) + " source URLs returned HTTP 2xx in the crawl" };
}

function auditCitations($: CheerioAPI, url: string, base: string, responses: Map<string, AuditV2PageInput>, record: RecordResult) {
  const selector = "blockquote, q, cite, [itemprop~='citation']";
  const citations = $(selector).toArray().filter(node => !$(node).parents(selector).length);
  if (!citations.length) {
    record("AIO-CITATION-CLAIM-MISMATCH", "unknown", url, { observedValue: "No explicit HTML citation signals were found for source review" });
    return;
  }
  const targets: string[] = [];
  let missing = 0;
  for (const node of citations) {
    const citation = $(node);
    const metadata = citation.find("a[href], link[href], [cite]");
    const related = citation.closest("figure,p").find("figcaption a[href], cite a[href], a[rel~='cite']");
    const links = [citation, ...metadata.toArray().map(child => $(child)), ...related.toArray().map(child => $(child))];
    const values = links.flatMap(link => [link.attr("cite"), link.attr("href")]).filter(value => value && !value.trim().startsWith("#"));
    const resolved = values.flatMap(value => {
      const target = webUrl(value, base);
      return target ? [pageKey(target.href)!] : [];
    });
    if (!resolved.length) missing++;
    targets.push(...resolved);
  }
  record("AIO-CITATION-MISSING-SOURCE", missing ? "observed" : "passed", url, {
    selector, observedValue: String(missing) + " of " + citations.length + " citation elements without an associated HTTP(S) source link",
  });
  if (targets.length) {
    const result = crawlLinkStatus(distinct(targets), responses);
    record("AIO-CITATION-BROKEN-SOURCE", result.status, url, { selector, observedValue: result.value });
  }
  record("AIO-CITATION-CLAIM-MISMATCH", "unknown", url, {
    selector, observedValue: "Whether the source supports the quotation or claim was not assessed",
  });
}

function auditLlms(url: string, file: AuditV2PageInput, responses: Map<string, AuditV2PageInput>, record: RecordResult) {
  const found = file.status >= 200 && file.status < 300;
  const absent = file.status === 404 || file.status === 410;
  record("GEO-LLMS-TXT-OPTIONAL-MISSING", found ? "passed" : absent ? "observed" : "unknown", url, {
    observedValue: "Optional Markdown file response: HTTP " + file.status,
  });
  if (!found) return;
  const links = [...file.html.matchAll(/\[[^\]\n]+\]\(<?([^\s>)]+)>?(?:\s+"[^"]*")?\)/gu)];
  const hasTitle = /^#\s+\S/mu.test(file.html) && !/^\s*</u.test(file.html);
  record("GEO-LLMS-TXT-FORMAT", hasTitle ? "passed" : "needs_review", url, {
    observedValue: hasTitle ? "A Markdown H1 was found" : "The response did not start as Markdown with an identifiable H1",
  });
  const placeholder = /\b(?:lorem ipsum|your (?:site|company) (?:name|summary)|todo:\s*replace|replace this description)\b/iu.test(file.html);
  record("GEO-LLMS-TXT-PLACEHOLDER", placeholder ? "observed" : "passed", url, {
    observedValue: placeholder ? "Recognizable template placeholder text was found" : "No recognized template placeholder was found",
  });
  const targets = distinct(links.flatMap(match => {
    const target = webUrl(match[1], url);
    return target ? [pageKey(target.href)!] : [];
  }));
  if (!targets.length) return;
  const result = crawlLinkStatus(targets, responses);
  record("GEO-LLMS-TXT-BROKEN-LINK", result.status, url, { observedValue: result.value });
}

function auditPageContent($: CheerioAPI, url: string, mainText: string, nodes: Node[], record: RecordResult) {
  const structuredTypes = nodes.flatMap(types);
  const selectors = [
    { match: structuredTypes.includes("Product"), type: "Product", intent: "Transactional", signal: "Product markup" },
    { match: structuredTypes.includes("LocalBusiness"), type: "Local business", intent: "Local", signal: "LocalBusiness markup" },
    { match: structuredTypes.includes("FAQPage"), type: "FAQ / Support", intent: "Informational", signal: "FAQPage markup" },
    { match: structuredTypes.some(type => /^(?:Article|BlogPosting|NewsArticle)$/u.test(type)) || $("article").length > 0,
      type: "Article / Guide", intent: "Informational", signal: "Article markup or HTML element" },
    { match: new URL(url).pathname === "/", type: "Homepage / Brand", intent: "Navigational", signal: "root URL path" },
  ];
  const classification = selectors.find(candidate => candidate.match);
  record("CONTENT-PAGE-CLASSIFICATION", classification ? "needs_review" : "unknown", url, {
    observedValue: classification ? classification.type + " · " + classification.intent + " (" + classification.signal + ")" : "No supported page-type signal",
  });
  const wordCount = words(mainText).length;
  record("CONTENT-THIN-CANDIDATE", !wordCount ? "unknown" : wordCount < 40 ? "needs_review" : "passed", url, {
    observedValue: String(wordCount) + " main-text tokens detected; length is a review signal only",
  });
  record("CONTENT-QUALITY-REVIEW", "unknown", url, { observedValue: "Content quality and search intent satisfaction were not evaluated semantically" });
}

function auditDuplicates(pages: { url: string; text: string }[], record: RecordResult) {
  const candidates = pages.filter(page => words(page.text).length >= 20);
  if (candidates.length < 2) return;
  const groups = [...groupBy(candidates, page => page.text).values()];
  for (const group of groups) {
    for (const [index, page] of group.entries()) record("CONTENT-DUPLICATE-EXACT", group.length > 1 ? "needs_review" : "passed", page.url, {
      observedValue: group.length > 1
        ? "Identical normalized text across " + group.length + " crawl URLs, including " + evidenceTarget(group[index ? 0 : 1].url)
        : "No identical normalized main text in the eligible sample",
    });
  }
  const representatives = groups.map(group => {
    const tokens = group[0].text.split(" ");
    const shingles = new Set(tokens.slice(2).map((token, index) => tokens[index] + " " + tokens[index + 1] + " " + token));
    return { group, shingles };
  });
  const near = new Map<string, { similarity: number; otherUrl: string }>();
  for (const [index, left] of representatives.entries()) {
    for (let next = index + 1; next < representatives.length; next++) {
      const right = representatives[next];
      const max = Math.max(left.shingles.size, right.shingles.size);
      const min = Math.min(left.shingles.size, right.shingles.size);
      if (!max || min / max < 0.8) continue;
      let overlap = 0;
      for (const token of left.shingles) if (right.shingles.has(token)) overlap++;
      const similarity = overlap / (left.shingles.size + right.shingles.size - overlap);
      if (similarity < 0.8) continue;
      for (const [group, otherUrl] of [[left.group, right.group[0].url], [right.group, left.group[0].url]] as const) {
        for (const page of group) {
          if (similarity > (near.get(page.url)?.similarity ?? 0)) near.set(page.url, { similarity, otherUrl });
        }
      }
    }
  }
  for (const { url } of candidates) {
    const match = near.get(url);
    record("CONTENT-DUPLICATE-NEAR", match ? "needs_review" : "passed", url, {
      observedValue: match
        ? "Highest normalized main-text similarity: " + Math.round(match.similarity * 100) + "% with " + evidenceTarget(match.otherUrl)
        : "No near match in the eligible sample",
    });
  }
}

function eligiblePage($: CheerioAPI, page: AuditV2PageInput, url: string) {
  const robots = $("meta[name='robots' i], meta[name='googlebot' i]").toArray().map(node => $(node).attr("content") ?? "");
  const headers = list(page.robotsHeader).filter((value): value is string => typeof value === "string");
  const noindex = /^(?:noindex|none)$/iu;
  if (robots.some(value => value.split(",").some(token => noindex.test(token.trim())))) return false;
  if (headers.some(field => {
    let applies = true;
    return field.split(",").some(directive => {
      const token = directive.trim();
      const scope = /^(\*|[a-z][a-z0-9_-]*):\s*([a-z][a-z-]*)$/iu.exec(token);
      if (!scope) return applies && noindex.test(token);
      applies = /^(?:googlebot|\*)$/iu.test(scope[1]);
      return applies && noindex.test(scope[2]);
    });
  })) return false;
  const targets = distinct($("head link[rel~='canonical' i]").toArray().flatMap(node => {
    const target = webUrl($(node).attr("href"), url);
    return target ? [pageKey(target.href)!] : [];
  }));
  return targets.length !== 1 || targets[0] === url;
}

export function auditV2Content(pages: AuditV2PageInput[],
  reportQuestions?: (totals:{candidates:number; missingNearby:number; vagueCandidates:number})=>void): AuditV2Check[] {
  const responses = new Map<string, AuditV2PageInput>();
  for (const page of pages) {
    const url = pageKey(page.url);
    if (url && !responses.has(url)) responses.set(url, page);
  }
  const urls = [...responses.keys()].sort();
  const results: Result[] = [];
  const record: RecordResult = (ruleId, status, url, evidence) => {
    const bounded = { ...evidence, observedValue: evidence.observedValue?.slice(0, 240) };
    results.push({ ruleId, status, url, evidence: { url, ...bounded } });
  };
  const names = new Map<string, { url: string; name: string }[]>();
  const duplicateCandidates: { url: string; text: string; cohort: string }[] = [];

  for (const url of urls) {
    const page = responses.get(url)!;
    const parsed = new URL(url);
    if (/^\/llms(?:-full)?\.txt$/iu.test(parsed.pathname)) {
      auditLlms(url, page, responses, record);
      continue;
    }
    if (page.status < 200 || page.status >= 300 || !/<[a-z][\w:-]*(?:\s|\/?>)/iu.test(page.html)) continue;
    const $ = load(page.html);
    if (!eligiblePage($, page, url)) continue;
    const schema = readSchema($);
    const base = webUrl($("head base[href]").first().attr("href"), url)?.href ?? url;
    $("script,style,noscript,template,[hidden],[aria-hidden='true' i],"
      + "[style*='display:none' i],[style*='display: none' i],[style*='visibility:hidden' i],[style*='visibility: hidden' i]").remove();
    auditSchema($, url, schema, names, record);
    const questionTotals = auditQuestions($, url, schema.nodes, record);
    reportQuestions?.(questionTotals);
    auditCitations($, url, base, responses, record);
    $("nav,header,footer,aside").remove();
    const main = $("main,[role='main']").first();
    const text = textWithSpaces($, main.length ? main.toArray() : $("body").children().toArray()) || space($("body").text());
    auditPageContent($, url, text, schema.nodes, record);
    const language = $("html").attr("lang")?.trim().toLowerCase().split("-")[0] ?? "";
    duplicateCandidates.push({ url, text: normalize(text), cohort: parsed.origin + "\n" + language });
  }

  const conflicting = new Set<string>();
  for (const group of names.values()) {
    if (new Set(group.map(entry => entry.name)).size < 2) continue;
    for (const { url } of group) conflicting.add(url);
  }
  for (const url of distinct([...names.values()].flatMap(group => group.map(entry => entry.url)))) {
    record("GEO-SCHEMA-DUPLICATE-CONFLICT", conflicting.has(url) ? "needs_review" : "passed", url, {
      selector: schemaSelector, observedValue: conflicting.has(url) ? "A shared entity ID has multiple distinct names in the same document language" : "No name conflicts observed for comparable entity IDs",
    });
  }
  for (const cohort of groupBy(duplicateCandidates, page => page.cohort).values()) auditDuplicates(cohort, record);
  return summarize(results);
}
