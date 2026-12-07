import { z } from "zod";
import { maxCrawlDepth, maxImportedUrls, normalizeScanUrl } from "../lib/crawl-scope.ts";
export const auditInput = z.object({
  url: z.string().trim().url().max(2048),
  country: z.enum([
    "United States",
    "United Kingdom",
    "Israel",
    "Saudi Arabia",
    "United Arab Emirates",
    "Germany",
  ]),
  city: z.string().trim().min(1).max(100).optional(),
  language: z.enum(["English", "Arabic", "Hebrew", "German"]),
  device: z.enum(["Mobile", "Desktop"]),
  maxPages: z.number().int().min(0).max(10000),
  maxDepth: z.number().int().min(0).max(maxCrawlDepth).optional(),
  includeUrls: z.array(z.string().max(2048)).min(1).max(maxImportedUrls).optional(),
  performancePages: z.number().int().min(0).max(100).optional(),
  indexPublicBacklinks: z.boolean().optional(),
  trackGoogleAiMode: z.boolean().optional(),
  trackPlatformAi: z.boolean().optional(),
  keywordSource: z.enum(["provided", "extracted"]).optional(),
  keywords: z.array(z.string().trim().min(1).max(120)).max(200),
  authorized: z.literal(true),
}).superRefine((config, context) => {
  if (!config.includeUrls || !URL.canParse(config.url)) return;
  const origin = new URL(config.url).origin;
  for (const [index, raw] of config.includeUrls.entries()) {
    if (!normalizeScanUrl(raw, origin)) context.addIssue({
      code: "custom", path: ["includeUrls", index], message: "Use only HTTPS URLs from this project.",
    });
  }
});
