import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { db, getProject, getAudit, listAudits, saveAudit, saveProject } from "./db.ts";
import { hashPassword, verifyPassword } from "./passwords.ts";
import { getSecret, saveSecret } from "./secrets.ts";
import { auditInput } from "./contracts.ts";
import { validateTarget } from "./safe-fetch.ts";
import { accountEntitlements, BillingError, billingSummary } from "./billing.ts";
import { adminOverview, isAdmin, recordLogin } from "./admin.ts";
import { canClaimAdminRecovery, claimAdminRecovery, hasAdminRecoveryGrant } from "./admin-recovery.ts";
import { canVerifyAdminEmail, hasVerifiedAdminEmail, isAdminMailbox, sendAdminEmailCode, verifyAdminEmailCode } from "./admin-email.ts";
import { createReportKey, readClientReport, reportKeys, revokeReportKey } from "./client-reports.ts";
import { reserveSeoDraft, seoDraft, seoDraftEnabled } from "./seo-draft.ts";
import { auditV2Mode } from "./audit-v2-report.ts";
import { auditV2RuleVersion } from "../lib/audit-v2.ts";
import { handleGoogleSearch } from "./google-search.ts";
import { monitoringSettings, setMonitoring } from "./monitoring.ts";
import { enqueueScan } from "./scan-queue.ts";
import { compareArchiveBacklinkHosts, publicBacklinks } from "./backlink-index.ts";
import { createMcpOAuth } from "./mcp-oauth.ts";
import { createMcpTools } from "./mcp-tools.ts";
import { createUptimeMonitor, type UptimeControl } from "./uptime-monitor.ts";

const port = Number(process.env.PORT || 3000);
const bindHost = process.env.BIND_HOST || "0.0.0.0";
const allowedOrigins = new Set([
  "https://siteradar.site",
  "https://www.siteradar.site",
  "https://siteradar-30b3e.web.app",
  "https://siteradar-30b3e.firebaseapp.com",
  "http://127.0.0.1:3001",
  "http://localhost:3001",
  ...(process.env.FRONTEND_ORIGIN || "").split(",").map(value => value.trim()).filter(Boolean),
]);
const sessionCookie = "siteradar_session";
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
function json(res: ServerResponse, status: number, value: unknown) { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); }
function addCors(req: IncomingMessage, res: ServerResponse) {
  if (req.headers.origin && allowedOrigins.has(req.headers.origin)) { res.setHeader("Access-Control-Allow-Origin", req.headers.origin); res.setHeader("Access-Control-Allow-Credentials", "true"); res.setHeader("Vary", "Origin"); }
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization"); res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
}
function cookie(req: IncomingMessage, name: string) { return req.headers.cookie?.split(";").map(x => x.trim()).find(x => x.startsWith(`${name}=`))?.slice(name.length + 1); }
function sessionToken(req: IncomingMessage) {
  const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined;
  return bearer || cookie(req, sessionCookie);
}
function currentUser(req: IncomingMessage) {
  const token = sessionToken(req);
  if (!token) return null;
  const row = db.prepare("SELECT users.id,users.email,users.name FROM sessions JOIN users ON sessions.user_id=users.id WHERE token_hash=? AND expires_at>?").get(tokenHash(token), Date.now()) as Record<string, unknown> | undefined;
  return row ? { id: String(row.id), email: String(row.email), name: String(row.name) } : null;
}
async function readRawBody(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new BillingError(413, "Request body is too large.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}
async function readBody(req: IncomingMessage) {
  const raw = await readRawBody(req, 64_000);
  return raw.length ? JSON.parse(raw.toString("utf8")) : {};
}
function unauthorized(res: ServerResponse) { return json(res, 401, { error: "Sign in required." }); }
function issueSession(res: ServerResponse, userId: string) { const token = randomBytes(32).toString("hex"); db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(tokenHash(token), userId, Date.now() + 30 * 86400000); res.setHeader("Set-Cookie", `${sessionCookie}=${token}; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=2592000`); }

// Use a fixed public issuer, never one derived from the request.
const mcpIssuerSetting = process.env.SITERADAR_MCP_ISSUER?.trim() || "https://api-siteradar.apps.taqat.academy";
const mcpIssuer = mcpIssuerSetting === "off" ? undefined : new URL(mcpIssuerSetting).origin;
const mcpHost = mcpIssuer ? new URL(mcpIssuer).host : undefined;
if (mcpIssuer && (!mcpIssuer.startsWith("https://") || mcpIssuerSetting !== mcpIssuer)) {
  throw new Error("SITERADAR_MCP_ISSUER must be the public HTTPS origin with no path or trailing slash.");
}
const mcpOAuth = mcpIssuer ? createMcpOAuth({
  db, issuer: mcpIssuer, resource: mcpIssuer + "/mcp",
  async verifyCredentials(email, password) {
    const row = db.prepare("SELECT id,password_hash FROM users WHERE email=?").get(email.trim().toLowerCase());
    // A missing account also executes scrypt to reduce timing-based account enumeration.
    const candidate = typeof row?.password_hash === "string" ? row.password_hash : "00000000000000000000000000000000:" + "0".repeat(128);
    const valid = await verifyPassword(password,candidate);
    return valid && typeof row?.id === "string" ? {id:row.id} : null;
  },
}) : null;
const mcpTools = mcpOAuth && mcpIssuer ? createMcpTools({
  authenticate: mcpOAuth.authenticate,
  challenge: mcpOAuth.challenge,
  issuer: mcpIssuer,
  listProjects(owner,offset) {
    return db.prepare("SELECT id FROM projects WHERE owner_id=? ORDER BY created_at DESC,id DESC LIMIT 26 OFFSET ?")
      .all(owner,offset).flatMap(row=>typeof row.id === "string" ? getProject(row.id,owner) ?? [] : []);
  },
  findProject(owner,origin) {
    const row=db.prepare("SELECT id FROM projects WHERE owner_id=? AND origin=?").get(owner,origin);
    return typeof row?.id === "string" ? getProject(row.id,owner) : null;
  },
  listAudits(owner,projectId,offset) {
    return db.prepare("SELECT id FROM audits WHERE owner_id=? AND json_extract(body,'$.projectId')=? ORDER BY created_at DESC,id DESC LIMIT 26 OFFSET ?")
      .all(owner,projectId,offset).flatMap(row=>typeof row.id === "string" ? getAudit(row.id) ?? [] : []);
  },
  enqueue(owner,config) {
    const active=db.prepare("SELECT count(*) AS total FROM audits WHERE owner_id=? AND status IN ('queued','running')").get(owner);
    if (Number(active?.total ?? 0) >= 3) return {status:429};
    return enqueueScan(owner,config);
  },
  saveProject,getProject,getAudit,
}) : null;

// Opt in only on a deployment with durable database storage. No schedules are created by startup.
const uptime = process.env.SITERADAR_UPTIME_ENABLED === "true" ? createUptimeMonitor(db) : null;
const uptimeInterval = uptime ? setInterval(() => {
  void uptime.tick().catch(() => console.error("SiteRadar uptime worker could not complete a due check."));
},10_000).unref() : undefined;

const worker = spawn(process.execPath, [fileURLToPath(new URL("./worker.ts", import.meta.url))], { stdio: "inherit", env: process.env });
let shuttingDown = false;
worker.on("exit", code => { if (!shuttingDown && code) console.error(`Worker exited with ${code}.`); });

const server = createServer(async (req, res) => {
  addCors(req, res);
  if (req.headers.origin === "https://chatgpt.com" && req.headers.host?.toLowerCase() === mcpHost &&
      (req.url === "/mcp" || req.url === "/.well-known/oauth-protected-resource/mcp")) {
    res.setHeader("Access-Control-Allow-Origin", "https://chatgpt.com");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, MCP-Protocol-Version");
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate");
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  try {
    if (mcpHost && req.headers.host?.toLowerCase() === mcpHost) {
      if (mcpOAuth && await mcpOAuth.handle(req,res,url)) return;
      if (mcpTools && url.pathname === "/mcp") return await mcpTools(req,res);
    }
    if (req.method === "GET" && ["/", "/health"].includes(url.pathname)) return json(res, 200, { ok: true, service: "api_siteradar" });
    if (req.method === "GET" && url.pathname === "/health/audit-v2") {
      res.setHeader("Cache-Control", "no-store");
      return json(res, 200, { auditVersion: "2", ruleVersion: auditV2RuleVersion, mode: auditV2Mode() ?? "off" });
    }
    if (url.pathname.startsWith("/api/billing/") || url.pathname === "/api/billing") {
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "GET" && url.pathname === "/api/billing") {
        return json(res, 200, { data: await billingSummary(currentUser(req)) });
      }
      if (req.method === "POST" && ["/api/billing/checkout", "/api/billing/portal"].includes(url.pathname)) {
        return json(res, 410, { error: "SiteRadar is free with unlimited usage." });
      }
      return json(res, 404, { error: "Not found" });
    }
    if (url.pathname === "/api/auth/session" && req.method === "GET") return json(res, 200, { data: currentUser(req) });
    if (url.pathname === "/api/auth/sign-out" && req.method === "POST") { const token = req.headers.authorization?.slice(7) || cookie(req, sessionCookie); if (token) db.prepare("DELETE FROM sessions WHERE token_hash=?").run(tokenHash(token)); res.setHeader("Set-Cookie", `${sessionCookie}=; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=0`); return json(res, 200, { ok: true }); }
    if (["/api/auth/sign-in", "/api/auth/sign-up"].includes(url.pathname) && req.method === "POST") {
      const input = await readBody(req); const email = String(input.email || "").trim().toLowerCase(); const password = String(input.password || "");
      if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 10) return json(res, 400, { error: "Enter a valid email and a password of at least 10 characters." });
      let found = db.prepare("SELECT * FROM users WHERE email=?").get(email) as Record<string, unknown> | undefined;
      if (url.pathname.endsWith("sign-up")) { if (found) return json(res, 409, { error: "An account with this email already exists." }); if (String(input.name || "").trim().length < 2) return json(res, 400, { error: "Enter your name." }); const id = crypto.randomUUID(); db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run(id, email, String(input.name).trim(), await hashPassword(password), new Date().toISOString()); found = { id, email, name: String(input.name).trim() }; }
      else if (!found || !(await verifyPassword(password, String(found.password_hash)))) return json(res, 401, { error: "Email or password is incorrect." });
      const data = { id: String(found.id), email: String(found.email), name: String(found.name) }; issueSession(res, data.id); recordLogin(data.id); return json(res, 200, { data });
    }
    const current = currentUser(req);
    const uptimeRoute = /^\/api\/projects\/([a-z0-9-]{1,80})\/uptime$/i.exec(url.pathname);
    if (uptimeRoute) {
      res.setHeader("Cache-Control","private, no-store");
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return json(res,403,{error:"Request origin is not allowed."});
      if (!current) return unauthorized(res);
      if (!uptime) return json(res,503,{error:"Uptime monitoring is disabled on this deployment."});
      if (!getProject(uptimeRoute[1],current.id)) return json(res,404,{error:"Project not found."});
      if (req.method === "GET") return json(res,200,{data:uptime.get(current.id,uptimeRoute[1])});
      if (req.method !== "POST") return json(res,405,{error:"Method not allowed."});
      if (!req.headers["content-type"]?.startsWith("application/json")) return json(res,415,{error:"Expected JSON."});
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json(res,400,{error:"Invalid monitoring settings."});
      const keys = Object.keys(body);
      const settings: UptimeControl|null = body.enabled===false && keys.length===1 ? {enabled:false}
        : body.enabled===true && body.consent===true && [15,30,60].includes(body.minutes) && keys.length===3
        ? {enabled:true,consent:true,minutes:body.minutes} : null;
      if (!settings) return json(res,400,{error:"Choose an interval and explicitly authorize checking the saved HTTPS homepage."});
      const data=uptime.configure(current.id,uptimeRoute[1],settings);
      return data ? json(res,200,{data}) : json(res,409,{error:"The project is not eligible or the monitoring limit was reached."});
    }

    if (url.pathname === "/api/pro/client-report" && req.method === "GET") {
      res.setHeader("Cache-Control", "private, no-store");
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return json(res, 403, { error: "Request origin is not allowed." });
      const key = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
      const data = key ? readClientReport(key) : null;
      return data ? json(res, 200, { data }) : json(res, 401, { error: "Invalid report access key." });
    }
    const backlinkProject = /^\/api\/projects\/([a-z0-9-]+)\/backlinks$/i.exec(url.pathname);
    if (backlinkProject && req.method === "GET") {
      res.setHeader("Cache-Control", "private, no-store");
      if (!current) return unauthorized(res);
      const project = getProject(backlinkProject[1], current.id);
      if (!project) return json(res, 404, { error: "Project not found." });
      const rawCompetitors = url.searchParams.get("competitors") ?? "";
      const competitors = rawCompetitors ? rawCompetitors.toLowerCase().split(",") : [];
      if (competitors.length > 3 || rawCompetitors.length > 765) {
        return json(res, 400, { error: "Provide up to three competitor domains." });
      }
      let archiveCompetitors;
      try {
        archiveCompetitors = compareArchiveBacklinkHosts(competitors);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return json(res, 400, { error: "Provide up to three competitor domains." });
      }
      return json(res, 200, { data: { ...publicBacklinks(project.origin), archiveCompetitors } });
    }
    const projectKeys = /^\/api\/projects\/([a-z0-9-]+)\/report-keys$/i.exec(url.pathname);
    if (projectKeys && (req.method === "GET" || req.method === "POST")) {
      res.setHeader("Cache-Control", "private, no-store");
      if (!current) return unauthorized(res);
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return json(res, 403, { error: "Request origin is not allowed." });
      const projectId = projectKeys[1];
      const keys = reportKeys(current.id, projectId);
      if (!keys) return json(res, 404, { error: "Project not found." });
      if (req.method === "GET") return json(res, 200, { data: keys });
      if (!req.headers["content-type"]?.startsWith("application/json")) return json(res, 415, { error: "Expected JSON." });
      const body = await readBody(req);
      if (typeof body?.revoke === "string") {
        if (!revokeReportKey(current.id, projectId, body.revoke)) return json(res, 404, { error: "Report key not found." });
        return json(res, 200, { data: { keys: reportKeys(current.id, projectId) } });
      }
      const label = typeof body?.label === "string" ? body.label.trim() : "";
      if (!label || label.length > 80) return json(res, 400, { error: "Enter a client label." });
      const grant = createReportKey(current.id, projectId, label);
      if (!grant || "limitReached" in grant) return json(res, 409, { error: "The active report key limit was reached." });
      return json(res, 201, { data: { ...grant, keys: reportKeys(current.id, projectId) } });
    }
    if (url.pathname === "/api/pro/seo-draft") {
      res.setHeader("Cache-Control", "private, no-store");
      if (!current) return unauthorized(res);
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return json(res, 403, { error: "Request origin is not allowed." });
      if (req.method === "GET") return json(res, 200, { data: { enabled: seoDraftEnabled() } });
      if (req.method !== "POST") return json(res, 405, { error: "Method not allowed." });
      if (!seoDraftEnabled()) return json(res, 503, { error: "The workspace model is not configured." });
      if (!req.headers["content-type"]?.startsWith("application/json")) return json(res, 415, { error: "Expected JSON." });
      const body = await readBody(req);
      if (!body || typeof body.auditId !== "string" || typeof body.pageId !== "string" || !["ar", "en"].includes(body.language))
        return json(res, 400, { error: "Choose a saved audit page and language." });
      const audit = getAudit(body.auditId);
      const page = audit?.ownerId === current.id && audit.status === "completed"
        ? audit.pages.find(page => page.id === body.pageId)
        : undefined;
      if (!audit || !page) return json(res, 404, { error: "Saved page not found." });
      if (!reserveSeoDraft(current.id)) return json(res, 429, { error: "Draft limit reached." });
      try {
        return json(res, 200, { data: await seoDraft(audit, page, body.language) });
      } catch {
        return json(res, 502, { error: "A grounded draft could not be generated." });
      }
    }
    if (url.pathname.startsWith("/api/pro/google/")) {
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return json(res, 403, { error: "Request origin is not allowed." });
      if (await handleGoogleSearch(req, res, url, current?.id, () => readBody(req))) return;
    }
    const schedule = /^\/api\/projects\/([a-z0-9-]+)\/monitoring$/i.exec(url.pathname);
    if (schedule && (req.method === "GET" || req.method === "POST")) {
      res.setHeader("Cache-Control", "private, no-store");
      if (!current) return unauthorized(res);
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return json(res, 403, { error: "Request origin is not allowed." });
      if (req.method === "GET") {
        const data = monitoringSettings(current.id, schedule[1]);
        return data ? json(res, 200, { data }) : json(res, 404, { error: "Project not found." });
      }
      if (!req.headers["content-type"]?.startsWith("application/json")) return json(res, 415, { error: "Expected JSON." });
      const body = await readBody(req);
      if (!body || ![0, 1, 7, 30].includes(body.days)) return json(res, 400, { error: "Choose a valid schedule." });
      const data = setMonitoring(current.id, schedule[1], body.days);
      return data ? json(res, 200, { data }) : json(res, 404, { error: "Project not found or unavailable for monitoring." });
    }
    if (url.pathname === "/api/admin/email-verification") {
      res.setHeader("Cache-Control", "private, no-store");
      const token = sessionToken(req);
      if (!current || !token) return unauthorized(res);
      if (req.method !== "POST") return json(res, 405, { error: "Method not allowed." });
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return json(res, 403, { error: "Request origin is not allowed." });
      if (!req.headers["content-type"]?.startsWith("application/json")) return json(res, 415, { error: "Expected JSON." });
      const body = await readBody(req);
      const sessionHash = tokenHash(token);
      if (body?.action === "recover") {
        return claimAdminRecovery(current.email, current.id, body.code)
          ? json(res, 200, { ok: true })
          : json(res, 400, { error: "The activation code is invalid or expired." });
      }
      if (body?.action === "verify") {
        return verifyAdminEmailCode(sessionHash, current.id, current.email, body.code)
          ? json(res, 200, { ok: true })
          : json(res, 400, { error: "The verification code is invalid or expired." });
      }
      if (body?.action !== "send") return json(res, 400, { error: "Invalid verification request." });
      const result = await sendAdminEmailCode(sessionHash, current.id, current.email);
      if (result === "sent") return json(res, 200, { ok: true });
      if (result === "rate-limited") return json(res, 429, { error: "Wait before requesting another code." });
      return json(res, 503, { error: "Admin email verification is unavailable." });
    }
    if (url.pathname === "/api/admin/overview") {
      res.setHeader("Cache-Control", "private, no-store");
      if (req.method !== "GET") return json(res, 405, { error: "Method not allowed." });
      if (!current) return unauthorized(res);
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) {
        return json(res, 403, { error: "Admin access required." });
      }
      const token = sessionToken(req);
      if (!isAdminMailbox(current.email)) return json(res, 403, { error: "Admin access required." });
      if (!isAdmin(current.id) && !hasAdminRecoveryGrant(current.id) && (!token || !hasVerifiedAdminEmail(tokenHash(token), current.id, current.email))) {
        const emailVerification = canVerifyAdminEmail(current.email);
        return json(res, 403, {
          error: emailVerification ? "Admin access required." : "Admin email verification is unavailable.",
          emailVerification,
          adminRecovery: canClaimAdminRecovery(current.email),
        });
      }
      const data = adminOverview(url.searchParams);
      return data ? json(res, 200, { data }) : json(res, 404, { error: "Admin record not found." });
    }
    if (url.pathname === "/api/audits" && req.method === "GET") return current ? json(res, 200, { data: listAudits(current.id) }) : unauthorized(res);
    if (url.pathname === "/api/audits" && req.method === "POST") {
      if (!current) return unauthorized(res);
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) {
        return json(res, 403, { error: "Request origin is not allowed." });
      }
      const parsed = auditInput.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: parsed.error.issues[0]?.message || "Invalid audit configuration." });
      validateTarget(parsed.data.url);
      const { status, ...result } = enqueueScan(current.id, parsed.data);
      return json(res, status, result);
    }
    const match = url.pathname.match(/^\/api\/audits\/([^/]+)$/);
    if (match && ["GET", "PATCH"].includes(req.method || "")) { if (!current) return unauthorized(res); const audit = getAudit(match[1]); if (!audit || audit.ownerId !== current.id) return json(res, 404, { error: "Scan not found." }); if (req.method === "PATCH" && ["queued", "running"].includes(audit.status)) { audit.status = "cancelled"; audit.events.push({ time: new Date().toISOString(), message: "Cancellation requested." }); saveAudit(audit); } return json(res, 200, { data: audit }); }
    if (url.pathname === "/api/integrations" && req.method === "GET") {
      if (!current) return unauthorized(res);
      return json(res, 200, { data: { serpapi: !!getSecret(current.id, "serpapi"), browser: true, ...accountEntitlements(current.id) } });
    }
    if (url.pathname === "/api/integrations" && req.method === "POST") { if (!current) return unauthorized(res); const input = await readBody(req); if (input.provider !== "serpapi" || typeof input.key !== "string" || input.key.length > 512) return json(res, 400, { error: "Invalid provider key." }); saveSecret(current.id, "serpapi", input.key.trim()); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: "Not found" });
  } catch (error) { return json(res, error instanceof BillingError ? error.status : 400, { error: error instanceof Error ? error.message : "Request failed." }); }
});
function shutdown() { if (shuttingDown) return; shuttingDown = true; if (uptimeInterval) clearInterval(uptimeInterval); worker.kill("SIGTERM"); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); }
process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown); server.listen(port, bindHost, () => console.log(`SiteRadar API listening on port ${port}`));
