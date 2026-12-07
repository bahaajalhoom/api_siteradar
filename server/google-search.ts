import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { db } from "./db.ts";
import { getSecret, saveSecret } from "./secrets.ts";

const prefix = "/api/pro/google";
const provider = "pro-google";
const scopes = {
  search: "https://www.googleapis.com/auth/webmasters.readonly",
  analytics: "https://www.googleapis.com/auth/analytics.readonly",
} as const;
const tokenUrl = "https://oauth2.googleapis.com/token";
const sitesUrl = "https://www.googleapis.com/webmasters/v3/sites";
const adminUrl = "https://analyticsadmin.googleapis.com/v1beta/accountSummaries";
const dataUrl = "https://analyticsdata.googleapis.com/v1beta/properties";
const stateTtl = 10 * 60_000;
const topRows = 25;
const analyticsMetrics = ["activeUsers", "sessions", "engagedSessions", "engagementRate", "screenPageViews", "keyEvents"] as const;
const pacificDate = new Intl.DateTimeFormat("en", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });

type Service = keyof typeof scopes;
type Config = { clientId: string; clientSecret: string; callback: string; returnUrl: URL };
type Grant = {
  id: string;
  refreshToken: string;
  services: Service[];
  searchProperty: string | null;
  analyticsProperty: string | null;
};
type Property = { id: string; label: string };
type GoogleToken = { access_token?: string; refresh_token?: string; token_type?: string; expires_in?: number; scope?: string };
type DateRange = { startDate: string; endDate: string };
type SearchMetrics = { clicks: number; impressions: number; ctr: number; position: number | null };
type SearchRow = SearchMetrics & { keys?: string[] };
type SearchData = { rows?: SearchRow[] };
type AnalyticsMetrics = Record<(typeof analyticsMetrics)[number], number | null>;
type AnalyticsData = {
  dimensionHeaders?: { name: string }[];
  metricHeaders?: { name: string }[];
  rows?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[];
  metadata?: { subjectToThresholding?: boolean; samplingMetadatas?: unknown[]; timeZone?: string };
};
type CachedToken = { accessToken: string; grantId: string; refreshFingerprint: string; expiresAt: number };
const cachedTokens = new Map<string, CachedToken>();
const refreshes = new Map<string, Promise<string>>();
let schemaReady = false;

class RequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
class GoogleError extends Error {
  readonly status: number;
  readonly invalidGrant: boolean;

  constructor(status: number, invalidGrant: boolean) {
    super("Google request failed.");
    this.status = status;
    this.invalidGrant = invalidGrant;
  }
}

function webUrl(value: string) {
  const url = new URL(value);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password) {
    throw new Error("Invalid Google OAuth URL configuration.");
  }
  return url;
}

function configuredReturnUrl() {
  const origin = process.env.GOOGLE_OAUTH_RETURN_ORIGIN?.trim();
  const path = process.env.GOOGLE_OAUTH_RETURN_PATH?.trim() || "/app/settings/integrations/";
  if (!origin || !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/.test(path)) return null;
  try {
    const returnOrigin = webUrl(origin);
    return origin === returnOrigin.origin ? new URL(path, returnOrigin) : null;
  } catch {
    return null;
  }
}

function configuration(returnUrl: URL | null): Config | null {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const callback = process.env.GOOGLE_OAUTH_CALLBACK_URL?.trim();
  if (!clientId || !clientSecret || !callback || !returnUrl) return null;
  try {
    const callbackUrl = webUrl(callback);
    if (callbackUrl.pathname !== prefix + "/callback" || callback !== callbackUrl.href ||
        callbackUrl.search || callbackUrl.hash || callback.endsWith("?") || callback.endsWith("#")) return null;
    return { clientId, clientSecret, callback, returnUrl };
  } catch {
    return null;
  }
}

function ensureSchema() {
  if (schemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS pro_google_oauth_states (
      owner_id TEXT PRIMARY KEY,
      state_hash TEXT NOT NULL,
      verifier TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pro_google_oauth_expiry ON pro_google_oauth_states(expires_at);
  `);
  schemaReady = true;
}

function transaction<T>(work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function nonce() {
  return randomBytes(32).toString("base64url");
}
function digest(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}
function loadGrant(ownerId: string): Grant | null {
  const stored = getSecret(ownerId, provider);
  return stored ? JSON.parse(stored) as Grant : null;
}
function storeGrant(ownerId: string, grant: Grant | null) {
  saveSecret(ownerId, provider, grant ? JSON.stringify(grant) : "");
}
function currentGrant(ownerId: string, grantId: string): Grant {
  const grant = loadGrant(ownerId);
  if (!grant || grant.id !== grantId) {
    throw new RequestError(409, "The Google connection changed. Reload its status and try again.", "connection_changed");
  }
  return grant;
}
function propertyFor(grant: Grant, service: Service) {
  return service === "search" ? grant.searchProperty : grant.analyticsProperty;
}
function status(configured: boolean, grant: Grant | null) {
  return {
    configured,
    queryPagePairs: configured,
    connected: Boolean(grant),
    searchConsole: { granted: grant?.services.includes("search") ?? false, propertyId: grant?.searchProperty ?? null },
    analytics: { granted: grant?.services.includes("analytics") ?? false, propertyId: grant?.analyticsProperty ?? null },
  };
}

async function requestGoogle<T>(url: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new RequestError(502, "Google is unavailable. Try again in a moment.");
  }
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new GoogleError(response.status, error?.error === "invalid_grant");
  }
  return response.json().catch(() => {
    throw new RequestError(502, "Google returned an unreadable response.");
  }) as Promise<T>;
}

function exchange(config: Config, fields: Record<string, string>) {
  return requestGoogle<GoogleToken>(tokenUrl, {
    method: "POST",
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...fields }),
  });
}

function authorizationUrl(config: Config, ownerId: string) {
  const state = nonce();
  const verifier = nonce();
  transaction(() => {
    db.prepare("DELETE FROM pro_google_oauth_states WHERE expires_at <= ?").run(Date.now());
    db.prepare(`
      INSERT INTO pro_google_oauth_states (owner_id, state_hash, verifier, expires_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(owner_id) DO UPDATE SET state_hash=excluded.state_hash, verifier=excluded.verifier, expires_at=excluded.expires_at
    `).run(ownerId, digest(state), verifier, Date.now() + stateTtl);
  });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.callback,
    response_type: "code",
    scope: Object.values(scopes).join(" "),
    state,
    code_challenge: digest(verifier),
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "select_account consent",
  }).toString();
  return url.href;
}

function complete(res: ServerResponse, config: Config, outcome: "connected" | "denied" | "expired" | "error") {
  const url = new URL(config.returnUrl);
  url.searchParams.set("google", outcome);
  res.setHeader("Location", url.href);
  res.writeHead(303);
  res.end();
}

function grantedServices(scope: string | undefined): Service[] {
  const granted = typeof scope === "string" ? scope.trim().split(/\s+/) : [];
  return (Object.keys(scopes) as Service[]).filter((service) => granted.includes(scopes[service]));
}

async function callback(res: ServerResponse, url: URL, ownerId: string | undefined, config: Config) {
  const [state, ...duplicates] = url.searchParams.getAll("state");
  if (!ownerId || !state || duplicates.length || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
    return complete(res, config, "expired");
  }
  const stateHash = digest(state);
  const verifier = transaction(() => {
    const row = db.prepare(`
      SELECT verifier FROM pro_google_oauth_states
      WHERE owner_id=? AND state_hash=? AND expires_at>? AND verifier IS NOT NULL
    `).get(ownerId, stateHash, Date.now());
    if (!row) return null;
    // Keep the consumed row while Google responds so disconnect or a new start can invalidate the exchange.
    db.prepare("UPDATE pro_google_oauth_states SET verifier=NULL WHERE owner_id=?").run(ownerId);
    return String(row.verifier);
  });
  if (!verifier) return complete(res, config, "expired");

  try {
    if (url.searchParams.has("error")) {
      return complete(res, config, url.searchParams.get("error") === "access_denied" ? "denied" : "error");
    }
    const [code, ...otherCodes] = url.searchParams.getAll("code");
    if (!code || code.length > 4096 || otherCodes.length) return complete(res, config, "error");
    const token = await exchange(config, {
      grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: config.callback,
    });
    const services = grantedServices(token.scope);
    if (!services.length || !token.refresh_token || !token.access_token || token.token_type?.toLowerCase() !== "bearer") {
      return complete(res, config, "error");
    }
    const saved = transaction(() => {
      const { changes } = db.prepare(`
        DELETE FROM pro_google_oauth_states WHERE owner_id=? AND state_hash=? AND verifier IS NULL AND expires_at>?
      `).run(ownerId, stateHash, Date.now());
      if (changes !== 1) return false;
      storeGrant(ownerId, {
        id: nonce(), refreshToken: token.refresh_token!, services, searchProperty: null, analyticsProperty: null,
      });
      return true;
    });
    if (saved) cachedTokens.delete(ownerId);
    return complete(res, config, saved ? "connected" : "expired");
  } catch {
    return complete(res, config, "error");
  } finally {
    db.prepare("DELETE FROM pro_google_oauth_states WHERE owner_id=? AND state_hash=?").run(ownerId, stateHash);
  }
}

async function refreshAccess(config: Config, ownerId: string, grant: Grant) {
  let token: GoogleToken;
  try {
    token = await exchange(config, { grant_type: "refresh_token", refresh_token: grant.refreshToken });
  } catch (error) {
    if (!(error instanceof GoogleError) || !error.invalidGrant) throw error;
    const removed = transaction(() => {
      const current = currentGrant(ownerId, grant.id);
      if (current.refreshToken !== grant.refreshToken) return false;
      storeGrant(ownerId, null);
      return true;
    });
    if (!removed) throw new RequestError(409, "The Google connection changed. Try again.", "connection_changed");
    cachedTokens.delete(ownerId);
    throw new RequestError(409, "Google access has expired. Connect Google again.", "reconnect");
  }
  if (!token.access_token || token.token_type?.toLowerCase() !== "bearer") {
    throw new RequestError(502, "Google did not return an access token.");
  }
  const current = transaction(() => {
    const latest = currentGrant(ownerId, grant.id);
    if (latest.refreshToken !== grant.refreshToken) {
      throw new RequestError(409, "The Google connection changed. Try again.", "connection_changed");
    }
    if (token.refresh_token) latest.refreshToken = token.refresh_token;
    if (typeof token.scope === "string") {
      latest.services = grantedServices(token.scope);
      if (!latest.services.includes("search")) latest.searchProperty = null;
      if (!latest.services.includes("analytics")) latest.analyticsProperty = null;
    }
    if (!latest.services.length) {
      storeGrant(ownerId, null);
      return null;
    }
    if (token.refresh_token || typeof token.scope === "string") storeGrant(ownerId, latest);
    return latest;
  });
  if (!current) {
    cachedTokens.delete(ownerId);
    throw new RequestError(409, "Google access is no longer available. Connect Google again.", "reconnect");
  }
  const seconds = Math.min(Number(token.expires_in) - 60, 300);
  if (seconds > 0) {
    if (cachedTokens.size >= 256) {
      const oldest = cachedTokens.keys().next().value;
      if (oldest) cachedTokens.delete(oldest);
    }
    cachedTokens.set(ownerId, {
      accessToken: token.access_token, grantId: current.id, refreshFingerprint: digest(current.refreshToken),
      expiresAt: Date.now() + seconds * 1000,
    });
  }
  return token.access_token;
}

async function accessToken(config: Config, ownerId: string, grant: Grant, service: Service) {
  if (!grant.services.includes(service)) {
    throw new RequestError(403, "Google access for this service was not granted.", "scope_required");
  }
  const cached = cachedTokens.get(ownerId);
  if (cached && cached.grantId === grant.id && cached.refreshFingerprint === digest(grant.refreshToken) && cached.expiresAt > Date.now()) {
    return cached.accessToken;
  }
  cachedTokens.delete(ownerId);
  const pending = refreshes.get(grant.id) ?? refreshAccess(config, ownerId, grant);
  refreshes.set(grant.id, pending);
  try {
    const access = await pending;
    if (!currentGrant(ownerId, grant.id).services.includes(service)) {
      throw new RequestError(403, "Google access for this service was not granted.", "scope_required");
    }
    return access;
  } finally {
    refreshes.delete(grant.id);
  }
}

async function disconnect(ownerId: string) {
  const grant = transaction(() => {
    const current = loadGrant(ownerId);
    db.prepare("DELETE FROM pro_google_oauth_states WHERE owner_id=?").run(ownerId);
    storeGrant(ownerId, null);
    return current;
  });
  cachedTokens.delete(ownerId);
  if (!grant) return { revoked: true };
  try {
    const response = await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST", body: new URLSearchParams({ token: grant.refreshToken }),
      redirect: "error", signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    return { revoked: response.ok };
  } catch {
    return { revoked: false };
  }
}

function apiRequest<T>(url: string, token: string, body?: unknown) {
  const headers: Record<string, string> = { Authorization: "Bearer " + token };
  if (body === undefined) return requestGoogle<T>(url, { headers });
  headers["Content-Type"] = "application/json";
  return requestGoogle<T>(url, { method: "POST", headers, body: JSON.stringify(body) });
}

function searchPropertyId(id: string) {
  if (id.startsWith("sc-domain:")) return /^sc-domain:[a-z0-9.-]+$/i.test(id);
  try {
    const url = new URL(id);
    return /^https?:\/\//i.test(id) && Boolean(url.hostname) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

async function searchProperties(token: string): Promise<Property[]> {
  const { siteEntry = [] } = await apiRequest<{ siteEntry?: { siteUrl: string; permissionLevel: string }[] }>(sitesUrl, token);
  const readable = new Set(["siteOwner", "siteFullUser", "siteRestrictedUser"]);
  const properties = new Map<string, Property>();
  for (const item of siteEntry) {
    if (readable.has(item.permissionLevel) && typeof item.siteUrl === "string" && item.siteUrl.length <= 2048 && searchPropertyId(item.siteUrl)) {
      properties.set(item.siteUrl, { id: item.siteUrl, label: item.siteUrl });
    }
  }
  return [...properties.values()];
}

function analyticsPropertyId(id: string) {
  return /^[1-9][0-9]{0,18}$/.test(id);
}

async function analyticsProperties(token: string) {
  type AccountPage = {
    accountSummaries?: { propertySummaries?: { property: string; displayName?: string }[] }[];
    nextPageToken?: string;
  };
  const properties = new Map<string, Property>();
  const url = new URL(adminUrl);
  url.searchParams.set("pageSize", "100");
  let next: string | undefined;
  for (let page = 0; page < 10; page++) {
    if (next) url.searchParams.set("pageToken", next);
    const result: AccountPage = await apiRequest<AccountPage>(url.href, token);
    for (const account of result.accountSummaries ?? []) {
      for (const summary of account.propertySummaries ?? []) {
        const id = /^properties\/([1-9][0-9]{0,18})$/.exec(summary.property)?.[1];
        if (id) properties.set(id, { id, label: summary.displayName || id });
      }
    }
    next = result.nextPageToken;
    if (!next) break;
  }
  return { properties: [...properties.values()], truncated: Boolean(next) };
}

function googleDays(query: URLSearchParams) {
  const values = query.getAll("days");
  if (!values.length) return 28;
  if (values.length === 1 && ["7", "28", "90"].includes(values[0])) return Number(values[0]);
  throw new RequestError(400, "Choose a period of 7, 28, or 90 days.");
}

function searchPeriods(days: number) {
  const parts = pacificDate.formatToParts(new Date(Date.now()));
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
  const day = (offset: number) => new Date(Date.UTC(part("year"), part("month") - 1, part("day") - offset)).toISOString().slice(0, 10);
  return {
    current: { startDate: day(days + 2), endDate: day(3) },
    previous: { startDate: day(days * 2 + 2), endDate: day(days + 3) },
  };
}

function searchMetrics(row: SearchRow): SearchMetrics {
  return { clicks: row.clicks, impressions: row.impressions, ctr: row.ctr, position: row.position ?? null };
}

function compareRows(current: SearchRow[], previous: SearchRow[]) {
  const rows = new Map<string, { key: string; current: SearchMetrics | null; previous: SearchMetrics | null }>();
  for (const [period, list] of [["current", current], ["previous", previous]] as const) {
    for (const row of list) {
      const key = row.keys?.[0];
      if (!key) continue;
      const comparison = rows.get(key) ?? { key, current: null, previous: null };
      comparison[period] = searchMetrics(row);
      rows.set(key, comparison);
    }
  }
  return [...rows.values()];
}

function searchBreakdown(query: URLSearchParams) {
  const values = query.getAll("breakdown");
  if (!values.length) return;
  if (values.length === 1 && (values[0] === "device" || values[0] === "country")) return values[0];
  throw new RequestError(400, "Choose a device or country breakdown.");
}

function wantsQueryPageView(query: URLSearchParams) {
  const views=query.getAll("view");
  if (!views.length) return false;
  if (views.length!==1 || views[0]!=="query-page" || query.has("breakdown"))
    throw new RequestError(400, "Choose either the query-page view or one breakdown.");
  return true;
}

async function searchQueryPageReport(token: string, property: string, length: number) {
  const days=searchPeriods(length);
  const rowLimit=250;
  const endpoint=sitesUrl+"/"+encodeURIComponent(property)+"/searchAnalytics/query";
  const read=async(range: DateRange) => {
    const response=await apiRequest<SearchData>(endpoint,token,{
      ...range,dimensions:["query","page"],type:"web",dataState:"final",rowLimit,
    });
    return (response.rows??[]).slice(0,rowLimit).flatMap(row=>{
      if(row.keys?.length!==2||!row.keys.every(key=>typeof key==="string")) return [];
      const [query,page]=row.keys;
      if(!query||query.length>350||!page||page.length>3000) return [];
      return [{keys:[query,page],clicks:row.clicks,impressions:row.impressions,position:row.position??null}];
    });
  };
  const [current,previous]=await Promise.all([read(days.current),read(days.previous)]);
  return {property,days,current,previous,rowLimit,checkedAt:new Date().toISOString()};
}

async function searchReport(token: string, propertyId: string, days: number, breakdown?: "device" | "country") {
  const periods = searchPeriods(days);
  const endpoint = sitesUrl + "/" + encodeURIComponent(propertyId) + "/searchAnalytics/query";
  const read = async (range: DateRange, dimension?: "page" | "query" | "device" | "country") => {
    const response = await apiRequest<SearchData>(endpoint, token, {
      ...range, type: "web", dataState: "final",
      ...(dimension ? { dimensions: [dimension], rowLimit: topRows } : { rowLimit: 1 }),
    });
    return response.rows ?? [];
  };
  const { current, previous } = periods;
  if (breakdown) {
    const [now, before] = await Promise.all([read(current, breakdown), read(previous, breakdown)]);
    return { propertyId, periods, topRows, breakdown, rows: compareRows(now, before) };
  }
  const [now, before, pages, oldPages, queries, oldQueries] = await Promise.all([
    read(current), read(previous), read(current, "page"), read(previous, "page"),
    read(current, "query"), read(previous, "query"),
  ]);
  return {
    propertyId, periods, topRows,
    totals: { current: now[0] ? searchMetrics(now[0]) : null, previous: before[0] ? searchMetrics(before[0]) : null },
    pages: compareRows(pages, oldPages), queries: compareRows(queries, oldQueries),
  };
}

function runAnalytics(token: string, id: string, body: unknown) {
  return apiRequest<AnalyticsData>(dataUrl + "/" + id + ":runReport", token, body);
}

async function analyticsReport(token: string, propertyId: string, days: number) {
  const periods = {
    current: { startDate: days + "daysAgo", endDate: "yesterday" },
    previous: { startDate: days * 2 + "daysAgo", endDate: (days + 1) + "daysAgo" },
  };
  const result = await runAnalytics(token, propertyId, {
    dateRanges: [{ name: "current", ...periods.current }, { name: "previous", ...periods.previous }],
    metrics: analyticsMetrics.map((name) => ({ name })),
  });
  const dateIndex = result.dimensionHeaders?.findIndex((header) => header.name === "dateRange") ?? -1;
  function metrics(period: keyof typeof periods) {
    const row = result.rows?.find((entry) => entry.dimensionValues?.[dateIndex]?.value === period);
    if (!row) return null;
    const values = analyticsMetrics.map((name) => {
      const index = result.metricHeaders?.findIndex((header) => header.name === name) ?? -1;
      const value = row.metricValues?.[index]?.value;
      const number = value?.trim() ? Number(value) : NaN;
      return [name, Number.isFinite(number) ? number : null] as const;
    });
    return Object.fromEntries(values) as AnalyticsMetrics;
  }
  return {
    propertyId, periods, current: metrics("current"), previous: metrics("previous"),
    timeZone: result.metadata?.timeZone ?? null,
    thresholded: result.metadata?.subjectToThresholding === true,
    sampled: Boolean(result.metadata?.samplingMetadatas?.length),
  };
}

async function readProperty(service: Service, readBody: () => Promise<unknown>) {
  let body: unknown;
  try {
    body = await readBody();
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 413) throw new RequestError(413, "Request body is too large.");
    throw new RequestError(400, "A JSON property selection is required.");
  }
  const id = body && typeof body === "object" && "propertyId" in body ? body.propertyId : undefined;
  if (id === null) return null;
  if (typeof id !== "string" || !id || id.length > 2048 ||
      (service === "analytics" ? !analyticsPropertyId(id) : !searchPropertyId(id))) {
    throw new RequestError(400, service === "analytics" ? "Enter a numeric GA4 property ID." : "Choose a Search Console property.");
  }
  return id;
}

async function verifyProperty(token: string, service: Service, id: string) {
  if (service === "search") {
    const properties = await searchProperties(token);
    if (!properties.some((property) => property.id === id)) throw new RequestError(404, "Google did not list that Search Console property.");
  } else {
    await runAnalytics(token, id, {
      dateRanges: [{ startDate: "yesterday", endDate: "yesterday" }],
      metrics: [{ name: "sessions" }],
      limit: "1",
    });
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.writeHead(status);
  res.end(JSON.stringify(body));
}

function respondError(res: ServerResponse, error: unknown) {
  if (error instanceof RequestError) return json(res, error.status, { error: error.message, code: error.code });
  if (error instanceof GoogleError) {
    if (error.status === 401) return json(res, 409, { error: "Google rejected this connection. Reconnect Google and try again.", code: "connection_changed" });
    if (error.status === 403 || error.status === 404) {
      return json(res, 403, { error: "Google denied access. Check property permissions and enabled Google APIs." });
    }
    if (error.status === 429) return json(res, 429, { error: "Google's reporting quota was reached. Try again later." });
    return json(res, 502, { error: "Google could not complete this request." });
  }
  return json(res, 500, { error: "SiteRadar could not complete the Google request." });
}

export async function handleGoogleSearch(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ownerId: string | undefined,
  readBody: () => Promise<unknown>,
): Promise<boolean> {
  if (!url.pathname.startsWith(prefix + "/")) return false;
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");

  try {
    const route = url.pathname.slice(prefix.length + 1);
    const action = /^(search|analytics)\/(properties|property|report)$/.exec(route);
    if (!action && !["status", "connect", "callback", "disconnect"].includes(route)) {
      throw new RequestError(404, "Google route not found.");
    }
    const expectedMethod = route === "connect" || route === "disconnect" || action?.[2] === "property" ? "POST" : "GET";
    if (req.method !== expectedMethod) {
      res.setHeader("Allow", expectedMethod);
      throw new RequestError(405, "Method not allowed.");
    }

    const returnUrl = configuredReturnUrl();
    const config = configuration(returnUrl);
    if (route === "callback") {
      if (!config) throw new RequestError(503, "Google integration is not configured.");
      ensureSchema();
      await callback(res, url, ownerId, config);
      return true;
    }
    if (!ownerId) throw new RequestError(401, "Sign in required.");
    if (route === "status") {
      json(res, 200, { data: status(Boolean(config), loadGrant(ownerId)) });
      return true;
    }
    if (!returnUrl) throw new RequestError(503, "Google integration is not configured.");
    if (expectedMethod === "POST" && req.headers.origin !== returnUrl.origin) {
      throw new RequestError(403, "Request origin is not allowed.");
    }
    if (route === "disconnect") {
      ensureSchema();
      json(res, 200, { data: await disconnect(ownerId) });
      return true;
    }
    if (!config) throw new RequestError(503, "Google integration is not configured.");

    if (route === "connect") {
      ensureSchema();
      json(res, 200, { data: { authorizationUrl: authorizationUrl(config, ownerId) } });
    } else if (action) {
      const service = action[1] as Service;
      const operation = action[2];
      const grant = loadGrant(ownerId);
      if (!grant) throw new RequestError(409, "Connect Google to continue.", "reconnect");
      if (!grant.services.includes(service)) throw new RequestError(403, "Google access for this service was not granted.", "scope_required");

      const property = propertyFor(grant, service);
      const days = operation === "report" ? googleDays(url.searchParams) : 28;
      const paired = service === "search" && operation === "report" && wantsQueryPageView(url.searchParams);
      const breakdown = service === "search" && operation === "report" ? searchBreakdown(url.searchParams) : undefined;
      if (operation === "report" && !property) throw new RequestError(400, "Select a Google property first.");
      let data: unknown;
      if (operation === "property") {
        const selected = await readProperty(service, readBody);
        if (selected) {
          const token = await accessToken(config, ownerId, currentGrant(ownerId, grant.id), service);
          await verifyProperty(token, service, selected);
        }
        data = transaction(() => {
          const latest = currentGrant(ownerId, grant.id);
          if (!latest.services.includes(service)) throw new RequestError(403, "Google access for this service was not granted.", "scope_required");
          if (service === "search") latest.searchProperty = selected;
          else latest.analyticsProperty = selected;
          storeGrant(ownerId, latest);
          return status(true, latest);
        });
      } else {
        const token = await accessToken(config, ownerId, grant, service);
        if (operation === "properties") {
          data = service === "search" ? { properties: await searchProperties(token) } : await analyticsProperties(token);
        } else if (property) {
          data = service === "search"
            ? (paired ? await searchQueryPageReport(token, property, days) : await searchReport(token, property, days, breakdown))
            : await analyticsReport(token, property, days);
          if (propertyFor(currentGrant(ownerId, grant.id), service) !== property) {
            throw new RequestError(409, "The selected property changed. Reload and try again.", "connection_changed");
          }
        }
        if (!currentGrant(ownerId, grant.id).services.includes(service)) {
          throw new RequestError(403, "Google access for this service was not granted.", "scope_required");
        }
      }
      json(res, 200, { data });
    }
  } catch (error) {
    if (ownerId && error instanceof GoogleError && error.status === 401) cachedTokens.delete(ownerId);
    if (!res.headersSent) respondError(res, error);
  }
  return true;
}
