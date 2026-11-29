import { load } from "cheerio";
import { archiveBacklinkSummary, archiveHost, archiveTargetHost, initArchiveBacklinks, queryArchiveBacklinks } from "./archive-backlinks.ts";
import { db } from "./db.ts";
import { validateTarget } from "./safe-fetch.ts";

db.exec(`CREATE TABLE IF NOT EXISTS public_backlinks (
  source TEXT NOT NULL, source_host TEXT NOT NULL, target TEXT NOT NULL, target_host TEXT NOT NULL,
  anchor TEXT NOT NULL, rel TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, lost_at TEXT,
  PRIMARY KEY (source, target)
);
CREATE INDEX IF NOT EXISTS public_backlinks_target ON public_backlinks(target_host, lost_at, last_seen);
`);
initArchiveBacklinks(db);

function host(url: URL) {
  return url.hostname.replace(/^www\./, "").toLowerCase();
}

const maxLinksPerPage = 200;

export function observePublicBacklinks(pageUrl: string, html: string, at: string) {
  const source = validateTarget(pageUrl);
  if (source.search) return;
  const $ = load(html);
  if ($('meta[name="robots" i], meta[name="googlebot" i]').toArray()
    .some(meta => /\b(noindex|nofollow|none)\b/i.test($(meta).attr("content") ?? ""))) return;
  const links = new Map<string, { host: string; anchor: string; rel: string }>();
  const baseTag = $("head base[href]").first().attr("href");
  let base = source.href;
  if (baseTag) {
    try { base = new URL(baseTag, source).href; } catch { /* Ignore malformed base URLs. */ }
  }
  for (const element of $("a[href]").toArray()) {
    if (links.size > maxLinksPerPage) break;
    try {
      const target = new URL($(element).attr("href")!, base);
      if (target.protocol !== "https:" && target.protocol !== "http:") continue;
      if (host(target) === host(source) || target.search || target.username || target.password ||
          target.href.length > 2048 || target.port) continue;
      validateTarget("https://" + target.host);
      target.hash = "";
      if (!links.has(target.href)) links.set(target.href, {
        host: host(target),
        anchor: $(element).text().replace(/\s+/g, " ").trim().slice(0, 200),
        rel: ($(element).attr("rel") ?? "").toLowerCase().trim().slice(0, 120),
      });
    } catch { /* Invalid links are ignored. */ }
  }

  const upsert = db.prepare(`INSERT INTO public_backlinks VALUES(?,?,?,?,?,?,?,?,NULL)
    ON CONFLICT(source, target) DO UPDATE SET anchor=excluded.anchor, rel=excluded.rel,
    last_seen=excluded.last_seen, lost_at=NULL WHERE excluded.last_seen >= coalesce(public_backlinks.lost_at, public_backlinks.last_seen)`);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [target, link] of [...links].slice(0, maxLinksPerPage)) {
      upsert.run(source.href, host(source), target, link.host, link.anchor, link.rel, at, at);
    }
    if (links.size <= maxLinksPerPage) {
      db.prepare(`UPDATE public_backlinks SET lost_at=? WHERE source=? AND last_seen < ? AND lost_at IS NULL`)
        .run(at, source.href, at);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function readArchiveBacklinks(target: string) {
  const targetHost = /^https:\/\//i.test(target)
    ? archiveHost(validateTarget(target).hostname)
    : archiveTargetHost(target);
  return queryArchiveBacklinks(db, targetHost);
}

export function compareArchiveBacklinkHosts(hosts: string[]) {
  const domains = [...new Set(hosts.map(archiveTargetHost))];
  return domains.map(domain => ({ domain, ...archiveBacklinkSummary(db, domain) }));
}

export function publicBacklinks(projectUrl: string) {
  const project = validateTarget(projectUrl);
  const target = host(project);
  const summary = db.prepare(`SELECT
    count(*) FILTER (WHERE lost_at IS NULL) AS active,
    count(DISTINCT source_host) FILTER (WHERE lost_at IS NULL) AS referringDomains,
    count(*) FILTER (WHERE lost_at IS NOT NULL) AS lost
    FROM public_backlinks WHERE target_host=?`).get(target);
  const links = db.prepare(`SELECT source, source_host AS sourceHost, target, anchor, rel,
    first_seen AS firstSeen, last_seen AS lastSeen, lost_at AS lostAt
    FROM public_backlinks WHERE target_host=? ORDER BY coalesce(lost_at, last_seen) DESC, source, target LIMIT 100`).all(target);
  return {
    summary,
    links,
    archive: queryArchiveBacklinks(db, archiveHost(project.hostname)),
  };
}
