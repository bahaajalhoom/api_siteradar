import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const apiServer = here;
const fixture = mkdtempSync(join(tmpdir(), "siteradar-google-test-"));
const frontend = "https://app.example.test";
const callbackUrl = "https://api.example.test/api/pro/google/callback";
const prefix = "/api/pro/google";
const searchScope = "https://www.googleapis.com/auth/webmasters.readonly";
const analyticsScope = "https://www.googleapis.com/auth/analytics.readonly";
const site = "https://example.test/subpath/";
const googleTokenUrl = "https://oauth2.googleapis.com/token";
const sitesUrl = "https://www.googleapis.com/webmasters/v3/sites";
const adminUrl = "https://analyticsadmin.googleapis.com/v1beta/accountSummaries";
const dataUrl = "https://analyticsdata.googleapis.com/v1beta/properties/1234:runReport";
const originalFetch = globalThis.fetch;
let handleGoogleSearch, db, saveSecret, getSecret, respond, calls;

before(async () => {
  Object.assign(process.env, {
    DATA_DIR: join(fixture, "data"),
    GOOGLE_OAUTH_CLIENT_ID: "test-client",
    GOOGLE_OAUTH_CLIENT_SECRET: "test-client-secret",
    GOOGLE_OAUTH_CALLBACK_URL: callbackUrl,
    GOOGLE_OAUTH_RETURN_ORIGIN: frontend,
    GOOGLE_OAUTH_RETURN_PATH: "/app/settings/integrations/",
  });
  writeFileSync(join(fixture, "package.json"), '{"type":"module"}');
  copyFileSync(join(here, "google-search.ts"), join(fixture, "google-search.ts"));
  for (const file of ["db.ts", "resource-ids.ts", "secrets.ts"]) {
    copyFileSync(join(apiServer, file), join(fixture, file));
  }
  ({ handleGoogleSearch } = await import(pathToFileURL(join(fixture, "google-search.ts")).href));
  ({ db } = await import(pathToFileURL(join(fixture, "db.ts")).href));
  ({ saveSecret, getSecret } = await import(pathToFileURL(join(fixture, "secrets.ts")).href));
});
after(() => {
  globalThis.fetch = originalFetch;
  db?.close();
  rmSync(fixture, { recursive: true, force: true });
});
beforeEach(() => {
  calls = [];
  respond = () => assert.fail("Unexpected Google request");
  globalThis.fetch = async (url, init) => {
    assert.equal(init.redirect, "error");
    assert(init.signal instanceof AbortSignal);
    calls.push(String(url));
    return respond(new URL(url), init);
  };
});

async function route(path, { method = "GET", owner = "alice", body, origin = frontend } = {}) {
  const url = new URL(path.startsWith("/") ? path : prefix + "/" + path, "https://untrusted-host.test");
  const headers = {};
  let status, result;
  const handled = await handleGoogleSearch(
    { method, headers: origin === null ? {} : { origin, host: "untrusted-host.test" } },
    {
      setHeader(name, value) { headers[name.toLowerCase()] = value; },
      writeHead(code) { status = code; },
      end(value) { result = value ? JSON.parse(value) : undefined; },
    },
    url,
    owner ?? undefined,
    async () => body,
  );
  return { handled, status, headers, result };
}

function google(value, status = 200) {
  return Response.json(value, { status });
}
function tokenResponse(scope = searchScope + " " + analyticsScope) {
  return { access_token: "access-token", refresh_token: "refresh-secret", token_type: "Bearer", expires_in: 3600, scope };
}
async function start(owner) {
  const response = await route("connect", { method: "POST", owner, body: { returnTo: "https://evil.test/" } });
  assert.equal(response.status, 200);
  return new URL(response.result.data.authorizationUrl);
}
function finish(auth, owner, params = "code=sample-code") {
  return route("callback?state=" + auth.searchParams.get("state") + "&" + params, { owner, origin: null });
}
async function connect(owner, scope) {
  const auth = await start(owner);
  respond = (url, init) => {
    assert.equal(url.href, googleTokenUrl);
    assert.equal(init.body.get("grant_type"), "authorization_code");
    assert.equal(init.body.get("redirect_uri"), callbackUrl);
    return google(tokenResponse(scope));
  };
  assert.equal((await finish(auth, owner)).status, 303);
}
function tokenOr(url, init, other) {
  if (url.href !== googleTokenUrl) {
    assert.equal(init.headers.Authorization, "Bearer fresh-access");
    return other(url, init);
  }
  assert.equal(init.body.get("grant_type"), "refresh_token");
  assert.equal(init.body.get("refresh_token"), "refresh-secret");
  return google({ access_token: "fresh-access", expires_in: 3600, token_type: "Bearer" });
}

test("owns only its route prefix and requires an authenticated owner and exact mutation origin", async () => {
  assert.equal((await route("/api/pro/googleish/status")).handled, false);
  assert.equal((await route("status", { owner: null })).status, 401);
  for (const origin of ["https://evil.test", frontend + ".evil.test", null]) {
    assert.equal((await route("connect", { method: "POST", origin })).status, 403);
  }
  assert.equal((await route("disconnect")).status, 405);
  assert.equal((await route("missing")).status, 404);
  assert.deepEqual(calls, []);
});

test("uses only the configured callback and return target, consumes owner-bound state once, and encrypts the grant", async () => {
  const auth = await start("alice");
  assert.equal(auth.origin + auth.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(auth.searchParams.get("redirect_uri"), callbackUrl);
  assert.equal(auth.searchParams.get("access_type"), "offline");
  assert.deepEqual(auth.searchParams.get("scope").split(" ").sort(), [analyticsScope, searchScope]);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.equal((await finish(auth, "bob")).headers.location, frontend + "/app/settings/integrations/?google=expired");
  assert.equal((await finish(auth, null)).headers.location, frontend + "/app/settings/integrations/?google=expired");
  assert.deepEqual(calls, []);

  respond = (url, init) => {
    assert.equal(url.href, googleTokenUrl);
    const hash = createHash("sha256").update(init.body.get("code_verifier")).digest("base64url");
    assert.equal(hash, auth.searchParams.get("code_challenge"));
    return google(tokenResponse());
  };
  const result = await finish(auth, "alice", "code=sample-code&returnTo=https://evil.test/");
  assert.equal(result.status, 303);
  assert.equal(result.headers.location, frontend + "/app/settings/integrations/?google=connected");
  assert.match(result.headers["cache-control"], /no-store/);
  assert.equal(result.headers["referrer-policy"], "no-referrer");
  assert.match(getSecret("alice", "pro-google"), /refresh-secret/);
  assert.doesNotMatch(String(db.prepare("SELECT encrypted FROM secrets WHERE owner_id=?").get("alice").encrypted), /refresh-secret/);
  const status = await route("status");
  assert.equal(status.result.data.connected, true);
  assert.doesNotMatch(JSON.stringify(status), /refresh-secret|access-token|test-client-secret/);
  assert.equal((await route("status", { owner: "bob" })).result.data.connected, false);
  assert.match((await finish(auth, "alice")).headers.location, /google=expired$/);
  assert.deepEqual(calls, [googleTokenUrl]);
});

test("rejects expired, denied, superseded, and already-consumed state before another token exchange", async () => {
  const old = await start("expiry");
  const active = await start("expiry");
  assert.match((await finish(old, "expiry")).headers.location, /google=expired$/);
  assert.match((await finish(active, "expiry", "error=access_denied")).headers.location, /google=denied$/);
  assert.match((await finish(active, "expiry")).headers.location, /google=expired$/);
  const expired = await start("expiry");
  db.prepare("UPDATE pro_google_oauth_states SET expires_at=0 WHERE owner_id=?").run("expiry");
  assert.match((await finish(expired, "expiry")).headers.location, /google=expired$/);
  assert.deepEqual(calls, []);
});

test("rejects untrusted return configuration without a redirect", async () => {
  process.env.GOOGLE_OAUTH_RETURN_PATH = "//evil.test/";
  try {
    const result = await route("callback?state=anything");
    assert.equal(result.status, 503);
    assert.equal(result.headers.location, undefined);
  } finally {
    process.env.GOOGLE_OAUTH_RETURN_PATH = "/app/settings/integrations/";
  }
});

test("handles partial consent and reports missing scope before calling its API", async () => {
  await connect("partial", searchScope);
  const { result } = await route("status", { owner: "partial" });
  assert.equal(result.data.searchConsole.granted, true);
  assert.equal(result.data.analytics.granted, false);
  assert.equal((await route("analytics/properties", { owner: "partial" })).status, 403);
  assert.deepEqual(calls, [googleTokenUrl]);
});

test("persists only accessible Search Console properties and compares finalized totals and bounded top rows", async () => {
  const owner = "search";
  await connect(owner);
  respond = (url, init) => tokenOr(url, init, (url, init) => {
    if (url.href === sitesUrl) return google({ siteEntry: [
      { siteUrl: site, permissionLevel: "siteOwner" },
      { siteUrl: "sc-domain:blocked.test", permissionLevel: "siteUnverifiedUser" },
    ] });
    assert.equal(url.href, sitesUrl + "/" + encodeURIComponent(site) + "/searchAnalytics/query");
    const body = JSON.parse(init.body);
    assert.equal(body.dataState, "final");
    assert.equal(body.type, "web");
    const previous = body.startDate === "2026-11-13";
    assert.deepEqual([body.startDate, body.endDate], previous ? ["2026-11-13", "2026-11-19"] : ["2026-11-20", "2026-11-26"]);
    const grouping = body.dimensions?.[0];
    const summary = previous
      ? { clicks: 2, impressions: 20, ctr: 0.1, position: 9 }
      : { clicks: 6, impressions: 40, ctr: 0.15, position: 4 };
    if (!grouping) return google({ rows: [summary] });
    if (body.dimensions?.length===2) {
      assert.deepEqual(body.dimensions,["query","page"]);
      assert.equal(body.rowLimit,250);
      return google({rows:[{keys:["seo tools",site+"guide"],...summary},{keys:["unpaired"],...summary}]});
    }
    assert.equal(body.rowLimit, 25);
    return google({ rows: [{ keys: [grouping + "-shared"], ...summary }, { keys: [grouping + (previous ? "-previous" : "-current")], ...summary }] });
  });
  assert.deepEqual((await route("search/properties", { owner })).result.data.properties,
    [{ id: site, label: site }]);
  for (const propertyId of ["https://evil.test/", "sc-domain:blocked.test"]) {
    assert.equal((await route("search/property", { owner, method: "POST", body: { propertyId } })).status, 404);
  }
  assert.equal((await route("search/property", { owner, method: "POST", body: { propertyId: site } })).status, 200);
  const originalNow = Date.now;
  Date.now = () => Date.parse("2026-11-30T02:00:00Z");
  try {
    assert.equal((await route("search/report?days=400", { owner })).status, 400);
    const report = await route("search/report?days=7&propertyId=https%3A%2F%2Fevil.test", { owner });
    assert.equal(report.status, 200);
    assert.equal(report.result.data.totals.current.impressions, 40);
    assert.equal(report.result.data.totals.previous.ctr, 0.1);
    assert.equal(report.result.data.pages.find(row => row.key === "page-current").previous, null);
    assert.equal(report.result.data.queries.find(row => row.key === "query-previous").current, null);
    assert.equal((await route("search/report?breakdown=city", { owner })).status, 400);
    const beforePairedCalls=calls.length;
    const paired=await route("search/report?days=7&view=query-page&propertyId=https%3A%2F%2Fevil.test",{owner});
    assert.equal(paired.status,200);
    assert.equal(calls.length-beforePairedCalls,2);
    assert.equal(paired.result.data.property,site);
    assert.deepEqual(paired.result.data.current,[{keys:["seo tools",site+"guide"],clicks:6,impressions:40,position:4}]);
    assert.equal(paired.result.data.previous[0].clicks,2);
    assert.equal((await route("search/report?view=query-page&breakdown=device",{owner})).status,400);
    assert.equal((await route("search/report?view=query-page",{owner:null})).status,401);
    for (const dimension of ["device", "country"]) {
      const breakdown = await route("search/report?days=7&breakdown=" + dimension, { owner });
      assert.equal(breakdown.status, 200);
      assert.equal(breakdown.result.data.breakdown, dimension);
      const row = breakdown.result.data.rows.find(row => row.key === dimension + "-shared");
      assert.equal(row.current.clicks, 6);
      assert.equal(row.previous.clicks, 2);
    }

  } finally {
    Date.now = originalNow;
  }
});

test("paginates GA4 properties and validates manual numeric IDs through read-only reports", async () => {
  const owner = "analytics";
  await connect(owner);
  respond = (url, init) => tokenOr(url, init, (url, init) => {
    if (url.origin + url.pathname === adminUrl) {
      if (url.searchParams.get("pageToken")) {
        assert.equal(url.searchParams.get("pageToken"), "cursor+2");
        return google({ accountSummaries: [{ propertySummaries: [{ property: "properties/2345", displayName: "Second" }] }] });
      }
      return google({ accountSummaries: [{ propertySummaries: [{ property: "properties/1111", displayName: "First" }] }], nextPageToken: "cursor+2" });
    }
    if (url.href.endsWith("/9999:runReport")) return google({ error: { status: "PERMISSION_DENIED" } }, 403);
    assert.equal(url.href, dataUrl);
    const body = JSON.parse(init.body);
    if (body.limit === "1") return google({});
    assert.deepEqual(body.dateRanges, [
      { name: "current", startDate: "7daysAgo", endDate: "yesterday" },
      { name: "previous", startDate: "14daysAgo", endDate: "8daysAgo" },
    ]);
    return google({
      dimensionHeaders: [{ name: "dateRange" }],
      metricHeaders: body.metrics,
      rows: [
        { dimensionValues: [{ value: "previous" }], metricValues: [2, 3, 2, 0.66, 4, 0].map(value => ({ value: String(value) })) },
        { dimensionValues: [{ value: "current" }], metricValues: [3, 5, 4, 0.8, 8, 1].map(value => ({ value: String(value) })) },
      ],
      metadata: { subjectToThresholding: true },
    });
  });
  const list = await route("analytics/properties", { owner });
  assert.deepEqual(list.result.data.properties.map(property => property.id), ["1111", "2345"]);
  for (const propertyId of ["G-ABC", "properties/1234", "1234/../../123", "1234?x=1"]) {
    const before = calls.length;
    assert.equal((await route("analytics/property", { owner, method: "POST", body: { propertyId } })).status, 400);
    assert.equal(calls.length, before);
  }
  assert.equal((await route("analytics/property", { owner, method: "POST", body: { propertyId: "9999" } })).status, 403);
  assert.equal((await route("status", { owner })).result.data.analytics.propertyId, null);
  assert.equal((await route("analytics/property", { owner, method: "POST", body: { propertyId: "1234" } })).status, 200);
  const report = await route("analytics/report?days=7", { owner });
  assert.equal(report.status, 200);
  assert.equal(report.result.data.current.engagementRate, 0.8);
  assert.equal(report.result.data.previous.activeUsers, 2);
  assert.equal(report.result.data.thresholded, true);
});

test("clears only the current owner's grant on invalid refresh without exposing Google's error", async () => {
  const owner = "invalid-grant";
  await connect(owner);
  respond = () => google({ error: "invalid_grant", error_description: "sensitive-provider-detail" }, 400);
  const failed = await route("search/properties", { owner });
  assert.equal(failed.status, 409);
  assert.doesNotMatch(JSON.stringify(failed), /sensitive-provider-detail/);
  assert.equal((await route("status", { owner })).result.data.connected, false);
});

test("persists refresh rotation and invalidates pending consent on disconnect even when revoke fails", async () => {
  const owner = "disconnect";
  await connect(owner);
  respond = (url) => url.href === googleTokenUrl
    ? google({ access_token: "fresh-access", refresh_token: "rotated-secret", expires_in: 3600, token_type: "Bearer" })
    : google({ siteEntry: [] });
  assert.equal((await route("search/properties", { owner })).status, 200);
  assert.match(getSecret(owner, "pro-google"), /rotated-secret/);
  const pending = await start(owner);
  respond = (url, init) => {
    assert.equal(url.href, "https://oauth2.googleapis.com/revoke");
    assert.equal(init.body.get("token"), "rotated-secret");
    assert.equal(getSecret(owner, "pro-google"), "");
    return google({ error: "unavailable" }, 503);
  };
  const result = await route("disconnect", { owner, method: "POST" });
  assert.equal(result.status, 200);
  assert.equal(result.result.data.revoked, false);
  assert.equal((await route("status", { owner })).result.data.connected, false);
  assert.match((await finish(pending, owner)).headers.location, /google=expired$/);
});

test("a disconnect while code exchange is in flight cannot restore the grant", async () => {
  const owner = "racing";
  const pending = await start(owner);
  respond = async () => {
    assert.equal((await route("disconnect", { owner, method: "POST" })).status, 200);
    return google(tokenResponse());
  };
  assert.match((await finish(pending, owner)).headers.location, /google=expired$/);
  assert.equal(getSecret(owner, "pro-google"), "");
});

test("allows an authenticated owner to disconnect when OAuth credentials have been removed", async () => {
  const owner = "retired-client";
  await connect(owner);
  const previous = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  try {
    const status = await route("status", { owner });
    assert.equal(status.result.data.configured, false);
    assert.equal(status.result.data.connected, true);
    respond = (url) => {
      assert.equal(url.href, "https://oauth2.googleapis.com/revoke");
      return new Response(null, { status: 200 });
    };
    const disconnected = await route("disconnect", { owner, method: "POST" });
    assert.equal(disconnected.status, 200);
    assert.equal(disconnected.result.data.revoked, true);
    assert.equal(getSecret(owner, "pro-google"), "");
  } finally {
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = previous;
  }
});
