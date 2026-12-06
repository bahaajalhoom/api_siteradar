import { describe, expect, it, vi } from "vitest";
import type { AuditV2PageInput } from "../lib/audit-v2.ts";
import { auditV2Semantic, createAuditV2SemanticReviewer } from "./audit-v2-semantic.ts";

const env = {
  AUDIT_V2_SEMANTIC: "1",
  OLLAMA_BASE_URL: "https://ollama.example.test/proxy/",
  OLLAMA_MODEL: "fixture-model",
  OLLAMA_KEY: "fixture-token",
};
const question = "كيف أعيد ضبط الجهاز؟";
const answer = "اضغط زر إعادة الضبط لمدة عشر ثوان قبل تشغيل الجهاز مرة أخرى.";
const source = "دليل الشركة المصنعة لطراز الجهاز";
const claim = "يمكن إعادة ضبط جهاز المثال عبر الزر الموجود أسفل الغطاء.";
const page: AuditV2PageInput = {
  url: "https://example.test/guide",
  status: 200,
  html: `<main><h1>دليل المستخدم</h1><p>${claim}</p><h2>${question}</h2><p>${answer}</p>
    <blockquote>${claim}<cite><a href="https://source.test/manual">${source}</a></cite></blockquote>
    <script>PRIVATE_SCRIPT</script><form>PRIVATE_FORM</form><p hidden>PRIVATE_HIDDEN</p>
    <p style="display: none">PRIVATE_STYLE</p><p>Contact fixture@example.test or +1 (212) 555-0101</p></main>`,
};
const rating = (quote: string, score = 60) => ({ quote, score, confidence: 0.95 });
const result = {
  classification: { pageType: "article_guide", intent: "informational", quote: claim, confidence: 0.9 },
  content: [{ dimension: "intent_satisfaction", ...rating(answer) }],
  aeo: rating(answer),
  geo: rating(claim),
  aio: rating(source),
};
const response = (payload: unknown) => Response.json({ message: { content: JSON.stringify(payload) } });
const fixtureFetch = () => vi.fn<typeof fetch>().mockImplementation(async () => response(result));

describe("Audit v2 semantic review", () => {
  it("reads the opt-in and Ollama settings at call time through the public entry point", async () => {
    const fetch = fixtureFetch();
    vi.stubGlobal("fetch", fetch);
    try {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      expect((await auditV2Semantic([page], ["public entry point"])).assessments).toHaveLength(1);
      vi.stubEnv("AUDIT_V2_SEMANTIC", "0");
      expect(await auditV2Semantic([page], ["public entry point"])).toEqual({ checks: [] });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { ...env, AUDIT_V2_SEMANTIC: "true" },
    { ...env, OLLAMA_BASE_URL: "" },
    { ...env, OLLAMA_BASE_URL: "https://user:secret@ollama.example.test" },
    { ...env, OLLAMA_BASE_URL: "http://ollama.example.test" },
    { ...env, OLLAMA_BASE_URL: "https://ollama.com" },
    { ...env, OLLAMA_MODEL: "some-model:cloud" },
  ])("skips requests without explicit opt-in and a trusted endpoint/model", async (config) => {
    const fetch = fixtureFetch();
    expect(await createAuditV2SemanticReviewer({ env: config, fetch })([page], [])).toEqual({ checks: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns grounded Arabic assessments and sends a bounded schema request to the configured endpoint", async () => {
    const fetch = fixtureFetch();
    const output = await createAuditV2SemanticReviewer({ env, fetch })([page], ["دليل"]);
    const [endpoint, init] = fetch.mock.calls[0];
    const body = JSON.parse(String(init?.body));
    expect(String(endpoint)).toBe("https://ollama.example.test/proxy/api/chat");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
    expect(init?.redirect).toBe("error");
    expect(body).toMatchObject({ model: "fixture-model", stream: false, format: { type: "object" } });
    expect(init?.body).toContain(question);
    expect(init?.body).toContain("دليل");
    for (const privateValue of ["PRIVATE_SCRIPT", "PRIVATE_FORM", "PRIVATE_HIDDEN", "PRIVATE_STYLE", "fixture@example.test",
      "555-0101", page.url, "https://source.test/manual"]) {
      expect(init?.body).not.toContain(privateValue);
    }
    expect(output.semantic).toMatchObject({ provider: "ollama", model: "fixture-model", promptVersion: expect.any(String) });
    expect(output.assessments).toEqual([expect.objectContaining({
      url: page.url,
      classification: expect.objectContaining({ pageType: "article_guide", intent: "informational", quote: claim, confidence: 0.6 }),
      content: [{ dimension: "intent_satisfaction", quote: answer, score: 60, confidence: 0.6 }],
      aeo: expect.objectContaining({ question, quote: answer }),
      geo: expect.objectContaining({ quote: claim }),
      aio: expect.objectContaining({ quote: source }),
    })]);
    expect(output.checks).toHaveLength(4);
    for (const check of output.checks) {
      expect(check).toMatchObject({
        status: "needs_review", severity: "notice", confidence: 0.6, eligibleUrls: [page.url],
        evidence: [expect.objectContaining({ url: page.url, excerpt: expect.any(String) })],
      });
    }
  });

  it("rejects hallucinated quotes and refuses to assess a single-word answer or absent attribution", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response({
      ...result, aeo: rating(claim), geo: rating("Invented evidence."), aio: rating(claim),
    }));
    const shortPage = { ...page, html: `<main><p>${claim}</p><h2>${question}</h2><p>نعم</p></main>` };
    const output = await createAuditV2SemanticReviewer({ env, fetch })([shortPage], []);
    const request = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(JSON.parse(request.messages[1].content).aeo).toBeNull();
    expect(output.assessments?.[0]).toMatchObject({ content: [], aeo: null, geo: null, aio: null });
    expect(output.checks).toEqual(expect.arrayContaining(["content", "aeo", "geo", "aio"].map(category =>
      expect.objectContaining({ category, status: "unknown", affectedUrls: [] }),
    )));
  });

  it("omits pages with noindex declarations", async () => {
    const fetch = fixtureFetch();
    const review = createAuditV2SemanticReviewer({ env, fetch });
    const output = await review([
      { ...page, html: '<meta name="robots" content="noindex, follow">' + page.html },
      { ...page, robotsHeader: ["googlebot: noindex"] },
    ], []);
    expect(output).toEqual({ checks: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retries malformed model output once per page and reports unknown when retry fails", async () => {
    const bad = () => Response.json({ message: { content: "not JSON" } });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => bad())
      .mockImplementationOnce(async () => bad()).mockImplementationOnce(async () => response(result));
    const review = createAuditV2SemanticReviewer({ env, fetch });
    expect((await review([page], [])).assessments).toHaveLength(1);
    const output = await review([{ ...page, html: page.html.replace("دليل المستخدم", "عنوان مختلف") }], []);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(output.semantic).toBeUndefined();
    expect(output.assessments).toBeUndefined();
    expect(output.checks).toHaveLength(4);
    expect(output.checks.every(check => check.status === "unknown" && check.confidence === 0)).toBe(true);
  });

  it("handles provider failure without retry and accepts an explicit loopback URL", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const output = await createAuditV2SemanticReviewer({ env: { ...env, OLLAMA_BASE_URL: "http://127.0.0.1:11434" }, fetch })([page], []);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(output.checks.every(check => check.status === "unknown")).toBe(true);
  });

  it("samples at most three distinct usable pages and reuses cached content across URLs", async () => {
    const fetch = fixtureFetch();
    const review = createAuditV2SemanticReviewer({ env, fetch });
    const pages = [
      { ...page, url: "https://example.test/error", status: 503 },
      { ...page, url: "https://example.test/blank", html: "<main><form>Private form</form></main>" },
      page, page,
      ...["two", "three", "four"].map(label => ({
        ...page, url: `https://example.test/${label}`, html: page.html.replace("دليل المستخدم", label),
      })),
    ];
    const output = await review(pages, []);
    expect(output.assessments?.map(item => item.url)).toEqual([page.url, pages[4].url, pages[5].url]);
    expect(fetch).toHaveBeenCalledTimes(3);
    const alias = { ...page, url: "https://example.test/alias" };
    expect((await review([alias], [])).assessments?.[0].url).toBe(alias.url);
    expect(fetch).toHaveBeenCalledTimes(3);
    await review([alias], ["changed keyword"]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("caps context and evicts older cached content", async () => {
    const fetch = fixtureFetch();
    const review = createAuditV2SemanticReviewer({ env, fetch });
    await review([{ ...page, html: page.html.replace("</main>", `<p>${"short sentence. ".repeat(10_000)}LATE_SECRET</p></main>`) }], []);
    expect(String(fetch.mock.calls[0][1]?.body).length).toBeLessThan(10_000);
    expect(fetch.mock.calls[0][1]?.body).not.toContain("LATE_SECRET");
    for (let index = 0; index < 64; index++) await review([page], [`keyword ${index}`]);
    const longPage = { ...page, html: page.html.replace("</main>", `<p>${"short sentence. ".repeat(10_000)}LATE_SECRET</p></main>`) };
    await review([longPage], []);
    expect(fetch).toHaveBeenCalledTimes(66);
  });
});
