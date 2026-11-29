import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { exampleAudit } from "../server/test-audit.ts";

const mocks = vi.hoisted(() => ({
  handler: null as RequestListener | null,
  listen: vi.fn(),
}));

vi.mock("node:http", async importOriginal => ({
  ...await importOriginal<typeof import("node:http")>(),
  createServer: (handler: RequestListener) => {
    mocks.handler = handler;
    return { listen: mocks.listen };
  },
}));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: () => ({ on: vi.fn() }),
}));
vi.mock("nodemailer", () => ({
  default: {
    createTransport: () => { throw new Error("SMTP is disabled in this test"); },
  },
}));

const ownerEmail = "ahmad.ceo@siteradar.site";
const ownerId = "fixture-owner";
const memberId = "fixture-member";
const ownerToken = "fixture-owner-session-one";
const secondToken = "fixture-owner-session-two";
const memberToken = "fixture-member-session";
const expiredToken = "fixture-expired-session";
const overview = "/api/admin/overview";
const now = Date.UTC(2026, 0, 1);
const minute = 60_000;
const hour = 60 * minute;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

let directory: string;
let stores: typeof import("../server/db.ts") | undefined;
let projectId: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "siteradar-admin-access-"));
  vi.stubEnv("DATA_DIR", directory);
  // The allowlisted fixture has the wrong mailbox. The owner must use session proof.
  vi.stubEnv("ADMIN_USER_IDS", memberId);
  vi.stubEnv("ADMIN_SMTP_HOST", "smtp.example.test");
  vi.stubEnv("ADMIN_SMTP_PORT", "465");
  vi.stubEnv("ADMIN_SMTP_USER", "sender@example.test");
  vi.stubEnv("ADMIN_SMTP_PASSWORD", "fixture");
  vi.spyOn(Date, "now").mockReturnValue(now);
  stores = await import("../server/db.ts");

  const signals = ["SIGINT", "SIGTERM"] as const;
  const priorListeners = signals.map(signal => process.listeners(signal));
  try {
    await import("../server/http.ts");
  } finally {
    for (const [index, signal] of signals.entries()) {
      for (const listener of process.listeners(signal)) {
        if (!priorListeners[index].includes(listener)) process.removeListener(signal, listener);
      }
    }
  }

  const insertUser = stores.db.prepare("INSERT INTO users VALUES (?, ?, ?, ?, ?)");
  insertUser.run(ownerId, ownerEmail, "Owner", "fixture-password-hash", new Date(now).toISOString());
  insertUser.run(memberId, "member@example.test", "Member", "fixture-password-hash", new Date(now).toISOString());
  const insertSession = stores.db.prepare("INSERT INTO sessions VALUES (?, ?, ?)");
  insertSession.run(digest(ownerToken), ownerId, now + hour);
  insertSession.run(digest(secondToken), ownerId, now + hour);
  insertSession.run(digest(memberToken), memberId, now + hour);
  insertSession.run(digest(expiredToken), ownerId, now);

  const insertProof = stores.db.prepare(`
    INSERT INTO admin_email_sessions (session_hash, user_id, email, sent_at, code_expires_at, verified_until)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insertProof.run(digest(ownerToken), ownerId, ownerEmail, now, now, now + minute);
  insertProof.run(digest(secondToken), memberId, ownerEmail, now, now, now + hour);
  insertProof.run(digest(expiredToken), ownerId, ownerEmail, now, now, now + hour);

  projectId = stores.saveProject(ownerId, exampleAudit.config);
  stores.saveAudit({ ...exampleAudit, ownerId, projectId, status: "completed" });
});

afterAll(() => {
  stores?.db.close();
  delete (globalThis as typeof globalThis & { radarDb?: unknown }).radarDb;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

async function request(path: string, headers: Record<string, string> = {}, body?: object) {
  if (!mocks.handler) throw new Error("HTTP handler was not registered");
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    url: path,
    method: body ? "POST" : "GET",
    headers: body ? { ...headers, "content-type": "application/json" } : headers,
  });
  const responseHeaders: Record<string, string> = {};
  let status = 0;
  let result: unknown;
  const res = {
    setHeader: (name: string, value: string) => { responseHeaders[name.toLowerCase()] = value; },
    writeHead: (code: number) => { status = code; },
    end: (json: string) => { result = JSON.parse(json); },
  };
  await mocks.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  return { status, headers: responseHeaders, result };
}

it("requires a current signed-in session and the designated mailbox for the admin overview", async () => {
  expect(await request(overview)).toMatchObject({ status: 401, headers: { "cache-control": "private, no-store" } });
  expect(await request(overview, bearer(expiredToken))).toMatchObject({ status: 401 });
  expect(await request(overview, bearer(memberToken))).toMatchObject({ status: 403 });
  expect(await request("/api/admin/email-verification", {}, { action: "send" })).toMatchObject({ status: 401 });
});

it("requires proof for the same account and session, and denies access after sign-out", async () => {
  const allowed = await request(overview, { cookie: `siteradar_session=${ownerToken}` });
  expect(allowed).toMatchObject({ status: 200, result: { data: { view: "users" } } });
  expect(allowed.headers["cache-control"]).toBe("private, no-store");
  expect(JSON.stringify(allowed.result)).not.toContain("fixture-password-hash");
  expect(JSON.stringify(allowed.result)).not.toContain(digest(ownerToken));

  expect(await request(overview, bearer(secondToken))).toMatchObject({ status: 403 });
  vi.mocked(Date.now).mockReturnValue(now + minute);
  try {
    expect(await request(overview, bearer(ownerToken))).toMatchObject({ status: 403 });
    expect(await request("/api/auth/session", bearer(ownerToken))).toMatchObject({
      status: 200, result: { data: { id: ownerId } },
    });
  } finally {
    vi.mocked(Date.now).mockReturnValue(now);
  }

  expect(await request("/api/auth/sign-out", bearer(ownerToken), {})).toMatchObject({ status: 200 });
  expect(await request(overview, bearer(ownerToken))).toMatchObject({ status: 401 });
  expect(await request("/api/auth/session", bearer(secondToken))).toMatchObject({
    status: 200, result: { data: { id: ownerId } },
  });
});

it("limits report-key management to the project owner and keeps report access separate from sessions", async () => {
  const keys = `/api/projects/${projectId}/report-keys`;
  const report = "/api/pro/client-report";
  expect(await request(keys)).toMatchObject({ status: 401 });
  expect(await request(keys, bearer(memberToken))).toMatchObject({ status: 404 });
  expect(await request(keys, bearer(memberToken), { label: "Client" })).toMatchObject({ status: 404 });

  const issued = await request(keys, bearer(secondToken), { label: "Client" });
  expect(issued).toMatchObject({ status: 201 });
  const { key, keys: listed } = (issued.result as { data: { key: string; keys: { id: string }[] } }).data;
  expect(key).toMatch(/^sr_report_/);
  expect(listed).toHaveLength(1);
  const listing = await request(keys, bearer(secondToken));
  expect(listing).toMatchObject({ status: 200, result: { data: listed } });
  expect(JSON.stringify(listing.result)).not.toContain(key);

  expect(await request(keys, bearer(memberToken), { revoke: listed[0].id })).toMatchObject({ status: 404 });
  expect(await request(overview, bearer(key))).toMatchObject({ status: 401 });
  expect(await request(report, bearer(secondToken))).toMatchObject({ status: 401 });
  const shared = await request(report, bearer(key));
  expect(shared).toMatchObject({ status: 200, headers: { "cache-control": "private, no-store" } });
  const { reports } = (shared.result as { data: { reports: unknown[] } }).data;
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ pages: exampleAudit.pages.length, findings: exampleAudit.findings.length });
  expect(await request(keys, bearer(secondToken), { revoke: listed[0].id })).toMatchObject({ status: 200 });
  expect(await request(report, bearer(key))).toMatchObject({ status: 401 });
});
