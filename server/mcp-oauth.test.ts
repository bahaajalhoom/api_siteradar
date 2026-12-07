import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { createMcpOAuth } from "./mcp-oauth.ts";

const issuer = "https://api.example.test";
const resource = issuer + "/mcp";
const callback = "http://127.0.0.1:58483/callback";
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
let rig: ReturnType<typeof createMcpOAuth>;
let db: DatabaseSync;
let server: Server;
let base: string;
let time: number;
let passwordAttempts: number;
beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  time = Date.parse("2026-12-06T20:00:00Z");
  passwordAttempts = 0;
  rig = createMcpOAuth({db, issuer, resource, now:() => time,
    verifyCredentials: async (email, password) => {
      passwordAttempts++;
      return password === "standalone password" && email.endsWith("@example.test") ? {id:email.split("@")[0]} : null;
    },
  });
  server = createServer(async (req,res) => {
    if (new URL(req.url!,issuer).pathname === "/callback") { res.end("Connected"); return; }
    if (await rig.handle(req,res,new URL(req.url!,issuer))) return;
    const result = rig.authenticate(req);
    res.writeHead(result ? 200 : 401, {"Content-Type":"application/json"}).end(JSON.stringify(result));
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
afterEach(async () => {
  await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
  db.close();
});
function request(path: string, settings: RequestInit = {}) { return fetch(base + path, {...settings, redirect:"manual"}); }
function form(path: string, fields: Record<string,string>, origin?: string) {
  return request(path,{method:"POST",body:new URLSearchParams(fields),headers:origin ? {Origin:origin} : undefined});
}
async function register(redirects: string[] = [callback], extras: Record<string,unknown> = {}) {
  return request("/oauth/register",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({redirect_uris:redirects, token_endpoint_auth_method:"none", ...extras})});
}
async function start(clientId: string, extras: Record<string,string> = {}) {
  const params = new URLSearchParams({client_id:clientId, redirect_uri:callback, state:"one-tab",
    code_challenge:challenge, code_challenge_method:"S256", response_type:"code", resource, ...extras});
  return request("/oauth/authorize?" + params);
}
async function txFrom(response: Response) {
  expect(response.status).toBe(200);
  return (await response.text()).match(/name="transaction" value="([^"]+)"/)?.[1] ?? "";
}
function consent(transaction: string, email = "first@example.test", password = "standalone password", origin = issuer) {
  return form("/oauth/authorize",{transaction,email,password,decision:"approve"},origin);
}
function location(response: Response) { return new URL(response.headers.get("location")!); }
function exchange(clientId: string, code: string, extras: Record<string,string> = {}) {
  return form("/oauth/token",{client_id:clientId,code,code_verifier:verifier,redirect_uri:callback,
    resource,grant_type:"authorization_code",...extras});
}
function asBearer(token: string) { return request("/mcp",{headers:{Authorization:"Bearer " + token}}); }
describe("SiteRadar MCP OAuth",() => {
  it("publishes resource and DCR metadata with per-tool scopes and a S256 requirement", async () => {
    const meta = await (await request("/.well-known/oauth-protected-resource/mcp")).json();
    expect(meta).toMatchObject({resource,authorization_servers:[issuer],
      scopes_supported:["projects:read","projects:write","audits:read","audits:run"]});
    const as = await (await request("/.well-known/oauth-authorization-server")).json();
    expect(as).toMatchObject({issuer,registration_endpoint:issuer + "/oauth/register",code_challenge_methods_supported:["S256"],token_endpoint_auth_methods_supported:["none"]});
    expect(as.client_id_metadata_document_supported).toBeUndefined();
    expect(rig.challenge("projects:read")).toContain('scope="projects:read"');
    expect((await register(["https://example.test/callback"])).status).toBe(400);
    expect((await register(["http://user:pass@localhost:58211/callback"])).status).toBe(400);
    expect((await register(["http://127.0.0.1.evil.test:58211/callback"])).status).toBe(400);
    expect((await register(undefined,{token_endpoint_auth_method:"client_secret_post"})).status).toBe(400);
    expect((await request("/oauth/register",{method:"POST",headers:{"Content-Type":"application/json"},body:"a".repeat(10_000)})).status).toBe(413);
  });

  it("supports ChatGPT callback registration and binds successful and denied replies to the issuer", async () => {
    const cloud = "https://chatgpt.com/connector_platform_oauth_redirect";
    for (const bad of ["https://chatgpt.com.evil.test/connector_platform_oauth_redirect",
      cloud + "?next=https://evil.test", "https://chatgpt.com/other/path"]) {
      expect((await register([bad])).status).toBe(400);
    }
    expect((await register(["https://chatgpt.com/connector/oauth/example_id-2"])).status).toBe(201);
    const reg=await register([cloud]);
    expect(reg.status).toBe(201);
    const {client_id:id}=await reg.json();
    const tx=await txFrom(await start(id,{redirect_uri:cloud}));
    const done=await consent(tx);
    expect(done.status).toBe(303);
    const redirect=location(done);
    expect(redirect.origin+redirect.pathname).toBe(cloud);
    expect(redirect.searchParams.get("iss")).toBe(issuer);
    expect((await exchange(id,redirect.searchParams.get("code")!,{redirect_uri:cloud})).status).toBe(200);
    const denyTx=await txFrom(await start(id,{redirect_uri:cloud}));
    const denied=location(await form("/oauth/authorize",{transaction:denyTx,decision:"deny"},issuer));
    expect(denied.searchParams.get("iss")).toBe(issuer);
    expect(denied.searchParams.get("error")).toBe("access_denied");
  });

  it("registers Claude, Gemini CLI, and documented Gemini redirect origins without permitting arbitrary redirects", async () => {
    for (const uri of ["https://claude.ai/api/mcp/auth_callback", "http://localhost:55123/oauth/callback",
      "https://oauth-redirect.googleusercontent.com/r/test-app-siteradar-site",
      "https://oauth-redirect-test.googleusercontent.com/a/test-app-siteradar-site"]) {
      const reg=await register([uri]);
      expect(reg.status).toBe(201);
      const {client_id:id}=await reg.json();
      expect((await start(id,{redirect_uri:uri})).status).toBe(200);
      expect((await start(id,{redirect_uri:uri+"/"})).status).toBe(400);
    }
    for (const uri of ["https://claude.ai/api/mcp/auth_callback?next=https://x.test",
      "https://oauth-redirect.googleusercontent.com/r/../escape",
      "https://oauth-redirect.googleusercontent.com.evil.test/r/app"]) expect((await register([uri])).status).toBe(400);
  });

  it("binds consent to the exact browser transaction, client, redirect, resource, and verifier", async () => {
    const {client_id:id} = await (await register()).json();
    const {client_id:otherId} = await (await register()).json();
    expect((await start(id,{code_challenge_method:"plain"})).status).toBe(400);
    expect((await start(id,{resource:"https://different.test/mcp"})).status).toBe(400);
    expect((await start(id,{scope:"full_account"})).status).toBe(400);
    expect((await start(id,{redirect_uri:"http://127.0.0.1:58484/callback"})).status).toBe(400);
    const page = await start(id,{scope:"projects:read audits:run"});
    const body = await page.clone().text();
    expect(body).toContain("Queue scans");
    expect(body).toContain("delete projects");
    expect(body).toContain('href="/favicon.svg"');
    expect(body).not.toContain("Create a project");
    expect(page.headers.get("content-security-policy")).toContain("form-action");
    const tx = await txFrom(page);
    expect((await consent(tx,undefined,undefined,"https://foreign.test")).status).toBe(403);
    expect((await consent(tx,undefined,"wrong")).status).toBe(401);
    const approved = await consent(tx);
    expect(approved.status).toBe(303);
    const returned = location(approved);
    const code = returned.searchParams.get("code")!;
    expect(returned.origin + returned.pathname).toBe(callback);
    expect(returned.searchParams.get("state")).toBe("one-tab");
    expect((await consent(tx)).status).toBe(400);
    expect((await exchange(id,code,{code_verifier:"b".repeat(43)})).status).toBe(400);
    expect((await exchange(id,code,{resource:"https://other.test/mcp"})).status).toBe(400);
    expect((await exchange(otherId,code)).status).toBe(400);
    const valid = await exchange(id,code);
    expect(valid.status).toBe(200);
    const {access_token:access,refresh_token:refresh} = await valid.json();
    expect(await (await asBearer(access)).json()).toEqual({ownerId:"first",scopes:["projects:read","audits:run"]});
    expect(await (await asBearer(refresh)).json()).toBeNull();
    expect(await (await asBearer("0".repeat(64))).json()).toBeNull();
    expect(db.prepare("SELECT hash FROM siteradar_mcp_tokens WHERE hash=?").get(access)).toBeUndefined();
    expect((await exchange(id,code)).status).toBe(400);
    const {access_token:secondAccess} = await (await exchange(id,location(await consent(await txFrom(await start(id)),"second@example.test")).searchParams.get("code")!)).json();
    expect(await (await asBearer(secondAccess)).json()).toEqual({ownerId:"second",scopes:["projects:read","projects:write","audits:read","audits:run"]});
  });

  it("expires codes and tokens, rotates refresh grants, and revokes only the bound client", async () => {
    const {client_id:id} = await (await register()).json();
    const {client_id:otherId} = await (await register()).json();
    const approve = async () => location(await consent(await txFrom(await start(id)))).searchParams.get("code")!;
    const oldCode = await approve();
    time += 121_000;
    expect((await exchange(id,oldCode)).status).toBe(400);
    const code = await approve();
    const {access_token:oldAccess,refresh_token:oldRefresh} = await (await exchange(id,code)).json();
    time += 3_601_000;
    expect((await asBearer(oldAccess)).status).toBe(401);
    const renew = () => form("/oauth/token",{client_id:id,grant_type:"refresh_token",refresh_token:oldRefresh,resource});
    const {access_token:current,refresh_token:refresh} = await (await renew()).json();
    expect((await asBearer(current)).status).toBe(200);
    expect((await renew()).status).toBe(400);
    expect((await form("/oauth/revoke",{client_id:otherId, token:refresh})).status).toBe(200);
    expect((await asBearer(current)).status).toBe(200);
    expect((await form("/oauth/revoke",{client_id:id, token:refresh})).status).toBe(200);
    expect((await asBearer(current)).status).toBe(401);
  });

  it("supports deny without credentials and caps how often a transaction verifies a password", async () => {
    const {client_id:id} = await (await register()).json();
    const declined = await form("/oauth/authorize",{transaction:await txFrom(await start(id)),decision:"deny"},issuer);
    expect(location(declined).searchParams.get("error")).toBe("access_denied");
    expect(passwordAttempts).toBe(0);
    const tx = await txFrom(await start(id));
    for (let attempt = 0; attempt < 5; attempt++) expect((await consent(tx,undefined,"wrong")).status).toBe(401);
    expect((await consent(tx)).status).toBe(400);
    expect(passwordAttempts).toBe(5);
  });
  it("receives a same-origin browser POST and returns to the registered local callback", async () => {
    const localCallback = base + "/callback";
    const {client_id:id} = await (await register([localCallback])).json();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({viewport:{width:390,height:840}});
      page.setDefaultTimeout(4000);
      let originSeen: string | undefined;
      const statuses: number[] = [];
      await page.route(issuer + "/oauth/**", async route => {
        const requestData = route.request();
        const url = new URL(requestData.url());
        const headers = await requestData.allHeaders();
        const method = requestData.method();
        if (method === "POST") originSeen = headers.origin;
        const response = await request(url.pathname + url.search, {method,
          body:method === "POST" ? requestData.postData() : undefined,
          headers:method === "POST" ? {"Content-Type":headers["content-type"], Origin:headers.origin ?? ""} : undefined});
        statuses.push(response.status);
        const responseHeaders = Object.fromEntries(response.headers);
        for (const header of ["transfer-encoding","connection","content-length","keep-alive"]) delete responseHeaders[header];
        await route.fulfill({status:response.status, headers:responseHeaders, body:await response.text()});
      });
      const params = new URLSearchParams({client_id:id,redirect_uri:localCallback,state:"browser-state",response_type:"code",
        code_challenge:challenge,code_challenge_method:"S256",resource});
      await page.goto(issuer + "/oauth/authorize?" + params);
      await page.getByRole("heading",{name:"Connect SiteRadar",exact:true}).waitFor();
      expect(await page.getByRole("link",{name:"SiteRadar home"}).count()).toBe(1);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await page.getByLabel("Email").fill("first@example.test");
      await page.getByLabel("Password").fill("standalone password");
      await page.getByRole("button",{name:"Sign in and allow"}).click();
      expect(originSeen).toBe(issuer);
      expect(statuses).toEqual([200,303]);
      await page.waitForURL(url => url.href.startsWith(localCallback + "?"));
      expect(new URL(page.url()).searchParams.get("state")).toBe("browser-state");
      expect(new URL(page.url()).searchParams.get("code")).toMatch(/^sr_mcp_code_/);
    } finally { await browser.close(); }
  },15_000);

});
