import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

const scopeNames = ["projects:read", "projects:write", "audits:read", "audits:run"];
const defaultScopes = scopeNames.join(" ");
const minute = 60_000;
const day = 86_400_000;
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const random = (prefix: string) => prefix + randomBytes(32).toString("base64url");
const equals = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const loopbackHosts = ["127.0.0.1", "[::1]", "localhost"];

interface McpOAuthOptions {
  db: DatabaseSync;
  issuer: string;
  resource: string;
  verifyCredentials(email: string, password: string): Promise<{id: string} | null>;
  now?: () => number;
}
interface OAuthContext {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
  scope: string;
}

class UnexpectedBody extends Error {
  readonly status: number;
  constructor(status: number) { super("Invalid request body"); this.status = status; }
}
async function boundedBody(body: IncomingMessage, max: number) {
  if (Number(body.headers["content-length"]) > max) { body.resume(); throw new UnexpectedBody(413); }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const piece of body.iterator({destroyOnReturn: false})) {
    const chunk = Buffer.from(piece);
    size += chunk.length;
    if (size > max) { body.resume(); throw new UnexpectedBody(413); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function json(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"});
  res.end(JSON.stringify(payload));
}
const invalid = (res: ServerResponse, status: number, error: string) => json(res, status, {error});
function safeLoopback(raw: unknown, needsPort = true) {
  if (typeof raw !== "string" || raw.length > 512 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "http:" || !loopbackHosts.includes(url.hostname) || url.username || url.password || url.hash ||
    !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?\//.test(raw) ||
    (needsPort && !url.port)) return null;
  return url;
}
// Exact OpenAI-hosted OAuth callback shapes; all other remote redirects are rejected.
function allowedRedirect(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 512) return false;
  return /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,128})$/.test(raw)
    || raw === "https://claude.ai/api/mcp/auth_callback"
    || /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[A-Za-z0-9][A-Za-z0-9._~-]{0,299}$/.test(raw)
    || !!safeLoopback(raw);
}
const escape = (s: string) => s.replace(/[&<>"']/g, ch =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[ch] ?? ch);
function form(res: ServerResponse, tx: string, ctx: OAuthContext, error?: string, status = 200) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${new URL(ctx.redirectUri).origin}; frame-ancestors 'none'; base-uri 'none'`,
  });
  const permissions: Record<string, string> = {
    "projects:read":"Read your saved projects.", "projects:write":"Create a project when requested.",
    "audits:read":"Read your saved audits.", "audits:run":"Queue scans for websites you own or have permission to scan.",
  };
  const grant = ctx.scope.split(" ").map(scope => "<li>" + permissions[scope] + "</li>").join("");
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect SiteRadar</title>
<style>body{margin:0;font:16px system-ui;color:#132e23;background:#f2f7f3}main{max-width:420px;margin:6vh auto;padding:24px;background:white;border:1px solid #d9e4dd;border-radius:16px}label{display:grid;gap:.35rem;margin:1rem 0}input{padding:.65em;border:1px solid #748c7d;border-radius:6px}button{margin:0 .4rem .2rem 0;padding:.7em 1em;border:1px solid #195134;border-radius:8px;cursor:pointer}button[value=approve]{background:#195134;color:white}.error{color:#9e2022}</style>
<main><h1>Connect SiteRadar</h1><p>Sign in to your <a href="https://siteradar.site/">SiteRadar</a> account to connect the requesting MCP client.</p><ul>${grant}</ul><p>This connection cannot delete anything, publish changes, or access your account password.</p>
${error ? '<p class="error" role="alert">' + escape(error) + '</p>' : ''}
<form method="post" action="/oauth/authorize"><input type="hidden" name="transaction" value="${escape(tx)}">
<label>Email <input required type="email" name="email" autocomplete="username" maxlength="254"></label>
<label>Password <input required type="password" name="password" autocomplete="current-password" maxlength="256"></label>
<button name="decision" value="approve">Sign in and allow</button><button name="decision" value="deny" formnovalidate>Deny</button></form></main></html>`);
}
function redirect(res: ServerResponse, ctx: OAuthContext, properties: Record<string, string>, issuer: string) {
  const target = new URL(ctx.redirectUri);
  for (const [name, value] of Object.entries(properties)) target.searchParams.set(name, value);
  if (ctx.state) target.searchParams.set("state", ctx.state);
  target.searchParams.set("iss",issuer);
  res.writeHead(303, {Location: target.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"});
  res.end();
}
function fields(params: URLSearchParams, allowed: readonly string[]) {
  for (const name of allowed) if (params.getAll(name).length > 1) throw new UnexpectedBody(400);
  return Object.fromEntries(allowed.map(name => [name, params.get(name) ?? ""])) as Record<string, string>;
}

export function createMcpOAuth({
  db, issuer, resource, verifyCredentials, now = Date.now,
}: McpOAuthOptions) {
  const origin = new URL(issuer);
  const audience = new URL(resource);
  if (origin.protocol !== "https:" || origin.origin !== issuer || audience.origin !== issuer ||
    audience.href !== resource || audience.pathname !== "/mcp" || audience.search || audience.hash) throw new Error("Invalid SiteRadar OAuth issuer or resource");
  const protectedPath = "/.well-known/oauth-protected-resource/mcp";
  const paths = new Set([protectedPath, "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server",
    "/oauth/register", "/oauth/authorize", "/oauth/token", "/oauth/revoke"]);
  db.exec(`
    CREATE TABLE IF NOT EXISTS siteradar_mcp_clients (
      id TEXT PRIMARY KEY, redirects TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS siteradar_mcp_transactions (
      hash TEXT PRIMARY KEY, context TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS siteradar_mcp_codes (
      hash TEXT PRIMARY KEY, context TEXT NOT NULL, owner_id TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS siteradar_mcp_tokens (
      hash TEXT PRIMARY KEY, token_kind TEXT NOT NULL, owner_id TEXT NOT NULL, client_id TEXT NOT NULL,
      scope TEXT NOT NULL, resource TEXT NOT NULL, family TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS siteradar_mcp_limits (
      bucket TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (bucket, window)
    );
  `);
  let pruneAt = 0;
  function prune(timestamp: number) {
    if (timestamp < pruneAt) return;
    pruneAt = timestamp + minute;
    for (const table of ["clients", "transactions", "codes", "tokens"]) db.prepare(`DELETE FROM siteradar_mcp_${table} WHERE expires_at <= ?`).run(timestamp);
    db.prepare("DELETE FROM siteradar_mcp_limits WHERE window < ?").run(Math.floor(timestamp / (15 * minute)) - 1);
  }
  function allow(bucket: string, limit: number, timestamp: number) {
    const window = Math.floor(timestamp / (15 * minute));
    const row = db.prepare(`INSERT INTO siteradar_mcp_limits VALUES(?, ?, 1)
      ON CONFLICT (bucket, window) DO UPDATE SET count=count+1 WHERE count < ? RETURNING count`).get(bucket, window, limit);
    return Number(row?.count) <= limit;
  }
  function registered(clientId: string, redirectUri: string, timestamp: number) {
    if (!/^sr_mcp_client_[A-Za-z0-9_-]{43}$/.test(clientId) || !allowedRedirect(redirectUri)) return false;
    const row = db.prepare("SELECT redirects FROM siteradar_mcp_clients WHERE id=? AND expires_at>?").get(clientId, timestamp);
    return !!row && (JSON.parse(String(row.redirects)) as string[]).includes(redirectUri);
  }
  function issue(ownerId: string, clientId: string, scope: string, family: string, timestamp: number, refreshUntil: number) {
    const access = random("sr_mcp_access_"), refresh = random("sr_mcp_refresh_");
    const put = db.prepare("INSERT INTO siteradar_mcp_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    put.run(digest(access), "access", ownerId, clientId, scope, resource, family, timestamp + 60 * minute);
    put.run(digest(refresh), "refresh", ownerId, clientId, scope, resource, family, refreshUntil);
    return {access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope};
  }
  function authenticate(req: IncomingMessage): {ownerId: string; scopes: string[]} | null {
    const token = req.headers.authorization?.match(/^Bearer (sr_mcp_access_[A-Za-z0-9_-]{43})$/i)?.[1];
    if (!token) return null;
    const row = db.prepare("SELECT owner_id, scope FROM siteradar_mcp_tokens WHERE hash=? AND token_kind='access' AND resource=? AND expires_at>?")
      .get(digest(token), resource, now());
    return row ? {ownerId: String(row.owner_id), scopes: String(row.scope).split(" ")} : null;
  }
  function challenge(scope?: string) {
    return `Bearer resource_metadata="${issuer}${protectedPath}"${scope ? ', scope="' + scope + '"' : ""}`;
  }
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!paths.has(url.pathname)) return false;
    const time = now();
    const method = req.method;
    prune(time);
    try {
      if (method === "GET" && [protectedPath, "/.well-known/oauth-protected-resource"].includes(url.pathname)) {
        json(res, 200, {resource, authorization_servers:[issuer], scopes_supported:scopeNames, bearer_methods_supported:["header"]});
        return true;
      }
      if (method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        json(res, 200, {issuer, authorization_endpoint: issuer + "/oauth/authorize", token_endpoint: issuer + "/oauth/token",
          registration_endpoint: issuer + "/oauth/register", revocation_endpoint: issuer + "/oauth/revoke",
          response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
          authorization_response_iss_parameter_supported:true, code_challenge_methods_supported:["S256"], token_endpoint_auth_methods_supported:["none"], scopes_supported:scopeNames});
        return true;
      }
      if (method === "POST" && url.pathname === "/oauth/register") {
        if (!allow("client_register", 1800, time)) { invalid(res, 429, "temporarily_unavailable"); return true; }
        if (req.headers["content-type"]?.split(";", 1)[0].trim() !== "application/json") { invalid(res, 415, "invalid_request"); return true; }
        const body = JSON.parse(await boundedBody(req, 8192));
        if (!Array.isArray(body?.redirect_uris) || !body.redirect_uris.length || body.redirect_uris.length > 4 ||
          !body.redirect_uris.every((value: unknown) => allowedRedirect(value)) ||
          (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") ||
          (body.grant_types !== undefined && (!Array.isArray(body.grant_types) ||
            !body.grant_types.includes("authorization_code") || body.grant_types.some((value: unknown) => !["authorization_code", "refresh_token"].includes(String(value)))))) {
          invalid(res, 400, "invalid_client_metadata"); return true;
        }
        const clientId = random("sr_mcp_client_");
        db.prepare("INSERT INTO siteradar_mcp_clients VALUES (?, ?, ?)").run(clientId, JSON.stringify(body.redirect_uris), time + 90 * day);
        json(res, 201, {client_id: clientId, redirect_uris: body.redirect_uris, client_id_issued_at: Math.floor(time/1000),
          token_endpoint_auth_method:"none", grant_types:["authorization_code","refresh_token"], response_types:["code"]});
        return true;
      }
      if (method === "GET" && url.pathname === "/oauth/authorize") {
        if (!allow("authorize", 2400, time)) { invalid(res, 429, "temporarily_unavailable"); return true; }
        const input = fields(url.searchParams, ["client_id","redirect_uri","code_challenge","code_challenge_method","state","scope","resource","response_type"]);
        const scopes = [...new Set((input.scope.trim() || defaultScopes).split(/\s+/))];
        if (input.response_type !== "code" || input.code_challenge_method !== "S256" || !challengePattern.test(input.code_challenge) ||
            !input.state || input.state.length > 512 || (input.resource && input.resource !== resource) ||
            scopes.some(scope => !scopeNames.includes(scope)) || !registered(input.client_id, input.redirect_uri, time)) {
          invalid(res, 400, "invalid_request"); return true;
        }
        const info: OAuthContext = {clientId:input.client_id, redirectUri:input.redirect_uri, challenge:input.code_challenge,
          state:input.state, scope:scopes.join(" ")};
        const tx = random("sr_mcp_tx_");
        db.prepare("INSERT INTO siteradar_mcp_transactions(hash,context,expires_at) VALUES (?, ?, ?)").run(digest(tx), JSON.stringify(info), time + 10 * minute);
        form(res, tx, info);
        return true;
      }
      if (method !== "POST" || !["/oauth/authorize", "/oauth/token", "/oauth/revoke"].includes(url.pathname)) {
        invalid(res, 405, "invalid_request"); return true;
      }
      if (req.headers["content-type"]?.split(";", 1)[0].trim() !== "application/x-www-form-urlencoded") {
        invalid(res, 415, "invalid_request"); return true;
      }
      if (url.pathname === "/oauth/authorize") {
        if (req.headers.origin !== issuer) { invalid(res, 403, "invalid_request"); return true; }
        const input = fields(new URLSearchParams(await boundedBody(req, 8192)), ["transaction","email","password","decision"]);
        if (!/^sr_mcp_tx_[A-Za-z0-9_-]{43}$/.test(input.transaction) || !["deny","approve"].includes(input.decision)) {
          invalid(res, 400, "invalid_request"); return true;
        }
        const txHash = digest(input.transaction);
        const row = db.prepare(`UPDATE siteradar_mcp_transactions SET attempts=attempts+1
          WHERE hash=? AND expires_at>? AND attempts<5 RETURNING context`).get(txHash, time);
        if (!row) { invalid(res, 400, "invalid_request"); return true; }
        const info = JSON.parse(String(row.context)) as OAuthContext;
        if (input.decision === "deny") {
          db.prepare("DELETE FROM siteradar_mcp_transactions WHERE hash=?").run(txHash);
          redirect(res, info, {error:"access_denied"},issuer);
          return true;
        }
        const email = input.email.trim().toLowerCase();
        if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254 || input.password.length < 1 || input.password.length > 256 ||
          !allow("all_password_checks", 1200, time) || !allow("account:" + digest(email), 8, time)) {
          form(res, input.transaction, info, "Sign-in failed or rate limited. Try again later.", 401);
          return true;
        }
        const owner = await verifyCredentials(email, input.password);
        if (!owner) { form(res, input.transaction, info, "Sign-in failed. Check your credentials.", 401); return true; }
        db.exec("BEGIN IMMEDIATE");
        const code = random("sr_mcp_code_");
        try {
          const consumed = db.prepare("DELETE FROM siteradar_mcp_transactions WHERE hash=? AND expires_at>?").run(txHash, now());
          if (!consumed.changes) { db.exec("ROLLBACK"); invalid(res, 400, "invalid_request"); return true; }
          db.prepare("INSERT INTO siteradar_mcp_codes VALUES (?, ?, ?, ?)").run(digest(code), JSON.stringify(info), owner.id, now() + 2 * minute);
          db.exec("COMMIT");
        } catch (error) { db.exec("ROLLBACK"); throw error; }
        redirect(res, info, {code},issuer);
        return true;
      }
      if (!allow("token_requests", 9000, time)) { invalid(res, 429, "temporarily_unavailable"); return true; }
      const input = fields(new URLSearchParams(await boundedBody(req, 8192)), ["client_id","grant_type","code","code_verifier","redirect_uri","resource","scope","refresh_token","token"]);
      if (input.resource && input.resource !== resource) { invalid(res, 400, "invalid_target"); return true; }
      if (url.pathname === "/oauth/revoke") {
        if (/^sr_mcp_(access|refresh)_[A-Za-z0-9_-]{43}$/.test(input.token)) {
          db.prepare(`DELETE FROM siteradar_mcp_tokens WHERE family=(
            SELECT family FROM siteradar_mcp_tokens WHERE hash=? AND client_id=? AND resource=?
          )`).run(digest(input.token), input.client_id, resource);
        }
        json(res, 200, {});
        return true;
      }
      if (!["authorization_code","refresh_token"].includes(input.grant_type)) { invalid(res,400,"unsupported_grant_type"); return true; }
      db.exec("BEGIN IMMEDIATE");
      try {
        if (input.grant_type === "authorization_code") {
          const codeRow = /^sr_mcp_code_[A-Za-z0-9_-]{43}$/.test(input.code)
            ? db.prepare("SELECT context, owner_id FROM siteradar_mcp_codes WHERE hash=? AND expires_at>?").get(digest(input.code),time)
            : undefined;
          const info = codeRow ? JSON.parse(String(codeRow.context)) as OAuthContext : null;
          if (!codeRow || !info || info.clientId !== input.client_id || info.redirectUri !== input.redirect_uri ||
            !verifierPattern.test(input.code_verifier) || !equals(info.challenge, createHash("sha256").update(input.code_verifier).digest("base64url"))) {
            db.exec("ROLLBACK"); invalid(res,400,"invalid_grant"); return true;
          }
          db.prepare("DELETE FROM siteradar_mcp_codes WHERE hash=?").run(digest(input.code));
          const result = issue(String(codeRow.owner_id), input.client_id, info.scope, random("family_"), time, time + 30 * day);
          db.exec("COMMIT");
          json(res, 200, result);
          return true;
        }
        const row = /^sr_mcp_refresh_[A-Za-z0-9_-]{43}$/.test(input.refresh_token)
          ? db.prepare(`SELECT owner_id, scope, family, expires_at FROM siteradar_mcp_tokens
            WHERE hash=? AND token_kind='refresh' AND client_id=? AND resource=? AND expires_at>?`).get(digest(input.refresh_token), input.client_id, resource, time) : undefined;
        if (!row || (input.scope && input.scope !== row.scope)) { db.exec("ROLLBACK"); invalid(res,400,"invalid_grant"); return true; }
        db.prepare("DELETE FROM siteradar_mcp_tokens WHERE family=?").run(row.family);
        const result = issue(String(row.owner_id), input.client_id, String(row.scope), String(row.family),time, Number(row.expires_at));
        db.exec("COMMIT");
        json(res, 200, result);
        return true;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    } catch (error) {
      if (error instanceof UnexpectedBody) invalid(res,error.status,"invalid_request");
      else if (error instanceof SyntaxError) invalid(res,400,"invalid_request");
      else invalid(res,500,"server_error");
      return true;
    }
  }
  return {handle, authenticate, challenge};
}
