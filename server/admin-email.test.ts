import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail }) } }));

describe("admin mailbox proof", () => {
  it("requires a code delivered to the exact company mailbox in the current session", async () => {
    const directory = mkdtempSync(join(tmpdir(), "siteradar-admin-email-"));
    vi.stubEnv("DATA_DIR", directory);
    vi.stubEnv("ADMIN_SMTP_HOST", "smtp.example.test");
    vi.stubEnv("ADMIN_SMTP_USER", "sender@siteradar.site");
    vi.stubEnv("ADMIN_SMTP_PASSWORD", "fixture");
    const { db } = await import("./db.ts");
    try {
      const { canVerifyAdminEmail, hasVerifiedAdminEmail, sendAdminEmailCode, verifyAdminEmailCode } = await import("./admin-email.ts");
      const email = "ahmad.ceo@siteradar.site";
      expect(canVerifyAdminEmail("owner@siteradar.site")).toBe(false);
      expect(canVerifyAdminEmail("AHMAD.CEO@SITERADAR.SITE")).toBe(true);
      expect(canVerifyAdminEmail("owner@siteradar.site.example.test")).toBe(false);
      expect(canVerifyAdminEmail("owner@example.test@siteradar.site")).toBe(false);
      expect(hasVerifiedAdminEmail("current-session", "owner", email)).toBe(false);
      expect(await sendAdminEmailCode("current-session", "owner", email)).toBe("sent");
      expect(sendMail).toHaveBeenCalledOnce();
      const mail = sendMail.mock.calls[0][0];
      expect(mail.to.address).toBe(email);
      const code = mail.text.match(/\b[0-9a-f]{32}\b/)?.[0];
      expect(code).toBeTypeOf("string");
      expect(await sendAdminEmailCode("another-session", "owner", email)).toBe("rate-limited");
      expect(verifyAdminEmailCode("another-session", "owner", email, code)).toBe(false);
      expect(verifyAdminEmailCode("current-session", "wrong-owner", email, code)).toBe(false);
      expect(verifyAdminEmailCode("current-session", "owner", email, code)).toBe(true);
      expect(verifyAdminEmailCode("current-session", "owner", email, code)).toBe(false);
      expect(hasVerifiedAdminEmail("current-session", "owner", email)).toBe(true);
      expect(hasVerifiedAdminEmail("another-session", "owner", email)).toBe(false);
      vi.stubEnv("ADMIN_SMTP_PASSWORD", "");
      expect(hasVerifiedAdminEmail("current-session", "owner", email)).toBe(false);
    } finally {
      db.close();
      delete (globalThis as typeof globalThis & { radarDb?: unknown }).radarDb;
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
