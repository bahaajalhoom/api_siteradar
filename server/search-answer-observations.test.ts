import { expect, it, vi } from "vitest";
import { observeSearchAnswers, resolveDeferredOverview } from "./rankings.ts";

it("does not confuse organic results with answer citations", () => {
  const result = observeSearchAnswers({ organic_results: [{ link: "https://example.com/" }] }, "example.com");
  expect(result).toEqual({ answerBox: { state: "not_returned" }, aiOverview: { state: "not_returned" } });
});

it("resolves a follow-up token only when enabled and keeps the source response", async () => {
  const payload = { ai_overview: { page_token: "test-token" } };
  const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    ai_overview: { references: [{ link: "https://example.com/source" }] },
  }));
  expect(await resolveDeferredOverview(payload, "test-key", "example.com", false, request)).toEqual({ state: "sources_unavailable" });
  expect(request).not.toHaveBeenCalled();
  expect(await resolveDeferredOverview(payload, "test-key", "example.com", true, request)).toEqual({
    state: "observed", links: ["https://example.com/source"],
  });
  const url = new URL(String(request.mock.calls[0]?.[0]));
  expect(url.origin).toBe("https://serpapi.com");
  expect(url.searchParams.get("engine")).toBe("google_ai_overview");
  expect(url.searchParams.get("page_token")).toBe("test-token");
});

it("retains sources-unavailable when a follow-up fails", async () => {
  const request = vi.fn<typeof fetch>().mockRejectedValue(new Error("provider unavailable"));
  expect(await resolveDeferredOverview({ ai_overview: { page_token: "pending" } }, "test-key", "example.com", true, request))
    .toEqual({ state: "sources_unavailable" });
});

it("retains matching references and does not count lookalike hosts", () => {
  const result = observeSearchAnswers({
    answer_box: { link: "https://example.com.attacker.test/" },
    ai_overview: { references: [{ link: "https://docs.example.com/rules#passage" }] },
  }, "example.com");
  expect(result.answerBox).toEqual({ state: "observed", links: [] });
  expect(result.aiOverview).toEqual({ state: "observed", links: ["https://docs.example.com/rules#passage"] });
});

it("separates a pending Overview from an observed result without a matching source", () => {
  expect(observeSearchAnswers({ ai_overview: { page_token: "deferred" }, answer_box: { answer: "12" } }, "example.com")).toEqual({
    aiOverview: { state: "sources_unavailable" }, answerBox: { state: "sources_unavailable" },
  });
});
