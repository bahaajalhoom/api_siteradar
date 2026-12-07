# api_siteradar

Backend services for SiteRadar.

This repository contains the crawler, Chromium/Lighthouse/axe measurement
pipeline, ranking provider integration, SQLite persistence, authentication
helpers, and the durable worker queue. It is designed to run as a persistent
Node.js service at `https://api.siteradar.apps.taqat.academy`.

## Current contents

- `server/worker.ts` — queue consumer and audit lifecycle.
- `server/browser-audit.ts` — Chromium, Lighthouse, and axe.
- `server/safe-fetch.ts` and `server/browser-proxy.ts` — public HTTPS boundary.
- `server/checks.ts` — HTML observations and scoring.
- `server/rankings.ts` — optional SerpApi integration.
- `server/db.ts`, `auth.ts`, `secrets.ts` — local persistence and security helpers.

## Local setup

Requires Node.js 24.11+.

```bash
npm install
npx playwright install chromium
cp .env.example .env
npm run worker
```

`data/` contains the local SQLite database and encryption key. It must never be
committed or copied into a public repository.

## Production persistence

## Discovery and content checks

Ollama editorial review uses the configured Academy endpoint and `qwen2.5:1.5b`
from the backend worker. Override `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, or set
`OLLAMA_ENABLED=false` to disable. An optional `OLLAMA_API_KEY` is sent only
from the backend as a gateway Bearer header. Each audit samples at most three
pages, four discovery files and four keywords; snippets and generated output
are bounded, and the request has a 90-second deadline with no automatic retries.
Only supplied source IDs and exact source quotes are accepted. Suggestions
remain untrusted editorial opinions, require review, and do not alter scores.
Failures preserve technical results. The model can still misunderstand content;
uncertain or conflicting classifications are disclosed. No tokens or account
credentials are sent in prompts. The single worker serializes this project's
jobs; other projects using the same Ollama host need their own coordination.

Discovery reports inspect fetched robots directives, sitemap XML/URLs, and
llms Markdown. Editorial checks flag short explanations, repeated passages,
generic link labels, excluded observed link targets, duplicate full-text
companions, and claims requiring evidence. These are disclosed heuristics,
not semantic truth verification or predictions of search/AI rankings.
Repair guidance can include drafts from fetched page metadata; drafts retain
untrusted-data markers and require human review. Missing optional files are
Medium findings; a homepage Googlebot block is High and requires intent review.
Reference guidance: https://llmstxt.org/ and
https://developers.google.com/search/docs/appearance/ai-features .

## Production persistence details

The API uses `DATA_DIR` for SQLite and the encryption key. In production, set
`DATA_DIR` to the path of a persistent volume (for example `/data`) and mount
that volume before deploying. A Git commit/redeploy is not a database backup;
without a persistent volume every container restart can lose users, sessions,
audits, projects, and encrypted integrations. Back up `siteradar.sqlite` and
`.secrets-key` together; the database cannot decrypt saved integrations without
the same key.

## Free unlimited usage

Every account has unlimited projects, scans and saved keywords at $0.
Crawl time and resource safeguards still apply. Checkout and billing portal
creation are disabled. Existing account and report data is retained.

## Admin workspace

For company email verification, configure `ADMIN_SMTP_HOST`, `ADMIN_SMTP_PORT`
(465 or 587), `ADMIN_SMTP_USER` (the sending mailbox address) and
`ADMIN_SMTP_PASSWORD` in the API environment. A signed-in account with the configured owner
mailbox address can then request a verification code at `/admin-ahm/`.
The resulting admin access is bound to that sign-in session for up to 12 hours.

Open `/admin-ahm/` in the frontend. Set `ADMIN_USER_IDS` on the API to the
comma-separated IDs of existing SiteRadar accounts authorized to administer
the workspace. Find the intended account's ID in the existing SQLite
`users` table. The verified initial owner is allowed by default. An explicit empty value disables admin access.

The admin workspace reads account names and emails, project and scan counts,
and saved report statistics. It uses the same session as the main workspace.
The API requires the designated owner email and either a previously approved
account ID or a session with mailbox verification.
The endpoint only reads administration data.

The directory includes registration dates, valid session counts and recorded successful logins. Login history starts with this update. A valid session does not prove the user is currently online.

## Scheduled project monitoring

Enable monitoring in a project's Overview. The existing worker queues one audit
per due project and stores comparison alerts in the generated report. Scheduled
search snapshots use the account's own SerpApi integration and credits. Keep
`DATA_DIR` and its encryption key on the persistent volume across restarts.

## Search Console and GA4

Enable the Google Search Console API, Google Analytics Admin API and Google
Analytics Data API in the Google Cloud project. Configure a web OAuth client
with the exact `GOOGLE_OAUTH_CALLBACK_URL` as an authorized redirect URI. Set
`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` and the callback and
frontend origin variables from `.env.example`. The frontend connects from
Integrations using read-only scopes. Access requires a Google account with
permission to the selected properties and a signed-in SiteRadar session.
Verify the Google consent configuration before making the integration public.

## Client report API

Project owners can create and revoke 30-day report keys in the project's
Overview. Clients open the frontend's `/client-report/` and paste the key.
Automation may instead read `GET /api/pro/client-report` with the key as the
Bearer token. The response is limited to recent completed report summaries
for one project. Keys are returned once and stored as hashes.

## Remote SiteRadar MCP (Codex)

This service exposes a scoped Streamable HTTP MCP endpoint only on its configured public hostname. It opens a SiteRadar login and consent page and does not use a report key, a browser-session token, or a password passed to Codex.

1. Before any rollout, verify Taqat's mounted persistent `DATA_DIR` and test a private backup containing the SQLite database and its matching encryption key. See **Production persistence details** above.
2. The default issuer is `https://api-siteradar.apps.taqat.academy`. Override `SITERADAR_MCP_ISSUER` with the exact public HTTPS origin (no trailing slash), or set it to `off` to disable MCP. The MCP endpoint is that origin plus `/mcp`. Use a branded subdomain only after DNS, routing, and TLS work.
3. Add the endpoint to Codex as a remote MCP and authenticate in the browser. For the CLI and current DCR flow:

   ```sh
   codex mcp add siteradar-remote --url https://YOUR-API-HOST/mcp
   codex mcp login siteradar-remote --oauth-client-registration dcr --scopes projects:read,projects:write,audits:read,audits:run
   ```

The account grant can read its own projects or scans, create a project without editing an existing one, and queue an audit only after explicit authorization for the website. It cannot edit websites, publish, delete, or access other accounts. The MCP login password stays on the SiteRadar API host. Local stdio configuration is a separate option; a documentation page URL is not an MCP endpoint.

### Optional Google AI Mode observation

The authorized scan input supports `trackGoogleAiMode: true`. It is off by default. The visible Audit v2 worker submits up to two distinct, explicitly saved keywords to the [SerpApi Google AI Mode endpoint](https://serpapi.com/google-ai-mode-api) using the project owner's connected personal SerpApi key; it never uses the server-wide fallback key for this feature. It does not submit page content or the audited website URL. It does not run for scheduled, synthetic, shadow, or disabled v2 audits, or for auto-extracted keywords. Charges are against the connected SerpApi account, up to two requests per opted-in manual scan.

The report stores separate `Google AI Mode` query records, not mixed with Google AI Overview totals, with availability, citation counts and a bounded sample of public source URLs. Source URL query strings and fragments are removed; response text is not stored. This is evidence for sampled queries, not search-wide visibility or brand sentiment. Missing citations or an unavailable provider are not proof of absence.

The existing OAuth-scoped MCP `get_audit` tool reads the same saved evidence. For an eligible saved opt-in, MCP `start_audit` requires `ai_mode_credits_confirmed: true` after confirming the possible provider usage with the user.

### SiteRadar-operated AI visibility pilot
Separate from optional SerpApi. A manually requested, owner-authorized Audit v2 scan can opt in with `trackPlatformAi` and one public, explicitly entered search phrase, or a clearly labelled lookup naming the public domain when no explicit topic is supplied. The operator configures a dedicated OpenAI project key and model on the server; no customer credentials. Disabled unless the flag, key, model and daily cap are configured. Test on isolated data first; use a persistent database, operator budget and upstream spend controls before turning on. Resets of an ephemeral volume also reset the local cap. Each account can consume one reserved attempt per UTC day, one per audit, with a global cap in the same database. No automatic retry or scheduled paid AI use. The saved metric is labelled OpenAI API web search, not the ChatGPT consumer site; it measures citations from that sample, not global rank.

The direct pilot also supports Claude with its official web-search tool. Set only the operator-owned keys for providers to run. Each configured engine can consume one reserved attempt per account/day and one per audit, sharing the same global attempt cap. The operator must configure upstream project spend controls. Gemini Google Search Grounding is not wired because its terms restrict monitoring and extraction for analytics. Neither API sample is evidence of what the corresponding consumer application showed.

For the direct Perplexity adapter use the documented `perplexity/sonar` Agent API model; its evidence stays inside SiteRadar's report and is not exported by MCP. Grok API web-search samples use the operator's xAI credentials. Check applicable terms and collect any required consent before activating an upstream account.

### Independent competitor discovery
This is a narrow, operator-curated index of real public pages, not Google SERP data. It does not read other SiteRadar customers' audits and never makes outbound requests from the comparison endpoint. The collector respects robots rules, rejects cross-origin redirects and non-indexable pages, and stores only public titles, descriptions, headings and URLs.

1. Choose lawful public catalog seeds for a defined vertical. Run `npm run index:public-catalog -- --confirm-public-sources https://example.org/public-page` against a persistent staging catalog; at most 20 exact URLs per invocation.
2. Review which pages actually indexed. Compare an authorized completed audit whose keywords match the catalog, and expand sector coverage before presenting the feature beyond pilot users.
3. Set `SITERADAR_COMPETITOR_CATALOG_ENABLED=true` only after the catalog is ready. The comparison is owner-only through `/api/audits/:id/independent-competitors`; it reports candidate domains, matched terms, coverage and source links without a claimed Google position.
4. Keep the legacy optional Google ranking integration separate. Recheck public seeds periodically and do not equate missing candidates or stale pages with lack of real competition.

Local smoke with the official public PageScore, Sitelemetry, Ahrefs and Semrush tool pages indexed four matching domains for `website audit` / `SEO audit`, explicitly marked limited coverage. No search provider or credentials were used.
