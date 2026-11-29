import type { DatabaseSync } from "node:sqlite";
import { domainToASCII } from "node:url";

const historyLimit = 90;

type Provenance = {
  watFile: string;
  watRecord: number;
  warcRecordId: string | null;
};

export type ArchiveObservation = {
  source: string;
  sourceHost: string;
  target: string;
  targetHost: string;
  anchor: string | null;
  rel: string | null;
  observedAt: string;
  provenance: Provenance;
};

export function archiveHost(hostname: string) {
  return hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

export function archiveTargetHost(hostname: string) {
  const ascii = domainToASCII(hostname);
  const labels = ascii.replace(/\.$/, "").split(".");
  if (!/^[\p{L}\p{N}.\p{M}-]+$/u.test(hostname) || ascii.length > 254 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new TypeError("Specify a bare hostname, such as example.com.");
  }
  return archiveHost(ascii);
}

export function initArchiveBacklinks(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_backlinks (
      target_host TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL, source_host TEXT NOT NULL,
      anchor TEXT, rel TEXT, first_observed_at TEXT NOT NULL, last_observed_at TEXT NOT NULL,
      first_provenance TEXT NOT NULL, last_provenance TEXT NOT NULL,
      PRIMARY KEY (target_host, source, target)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS archive_backlinks_recent
      ON archive_backlinks(target_host, last_observed_at DESC, source, target);
    CREATE TABLE IF NOT EXISTS archive_backlink_dates (
      target_host TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL, observed_date TEXT NOT NULL,
      PRIMARY KEY (target_host, source, target, observed_date),
      FOREIGN KEY (target_host, source, target) REFERENCES archive_backlinks(target_host, source, target)
        ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS archive_backlink_dates_recent
      ON archive_backlink_dates(target_host, observed_date DESC);
  `);
}

export function archiveBacklinkWriter(db: DatabaseSync) {
  initArchiveBacklinks(db);
  const upsert = db.prepare(`INSERT INTO archive_backlinks (
    target_host, source, target, source_host, anchor, rel,
    first_observed_at, last_observed_at, first_provenance, last_provenance
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(target_host, source, target) DO UPDATE SET
      first_observed_at = min(first_observed_at, excluded.first_observed_at),
      first_provenance = CASE WHEN (excluded.first_observed_at, excluded.first_provenance)
        < (first_observed_at, first_provenance) THEN excluded.first_provenance ELSE first_provenance END,
      last_observed_at = excluded.last_observed_at,
      last_provenance = excluded.last_provenance,
      anchor = excluded.anchor,
      rel = excluded.rel
    WHERE (excluded.last_observed_at > last_observed_at)
      OR (excluded.last_observed_at = last_observed_at AND excluded.last_provenance < last_provenance)`);
  const updateFirst = db.prepare(`UPDATE archive_backlinks
    SET first_observed_at = ?, first_provenance = ?
    WHERE target_host = ? AND source = ? AND target = ?
      AND (first_observed_at, first_provenance) > (?, ?)`);
  const insertDate = db.prepare(`INSERT INTO archive_backlink_dates VALUES (?, ?, ?, ?)
    ON CONFLICT DO NOTHING`);
  const pruneDates = db.prepare(`DELETE FROM archive_backlink_dates
    WHERE target_host = ?1 AND source = ?2 AND target = ?3 AND observed_date < (
      SELECT observed_date FROM archive_backlink_dates
      WHERE target_host = ?1 AND source = ?2 AND target = ?3
      ORDER BY observed_date DESC LIMIT 1 OFFSET ${historyLimit - 1}
    )`);

  return (batch: ArchiveObservation[]) => {
    if (batch.length === 0) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of batch) {
        const key = [row.targetHost, row.source, row.target] as const;
        const provenance = JSON.stringify(row.provenance);
        const at = row.observedAt;
        const latest = upsert.run(...key, row.sourceHost, row.anchor, row.rel, at, at, provenance, provenance);
        if (!latest.changes) updateFirst.run(at, provenance, ...key, at, provenance);
        if (insertDate.run(...key, at.slice(0, 10)).changes) pruneDates.run(...key);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
}

export function archiveBacklinkSummary(db: DatabaseSync, targetHost: string) {
  return db.prepare(`SELECT count(*) AS observedLinks,
    count(DISTINCT source_host) AS referringHosts,
    min(first_observed_at) AS firstObservedAt, max(last_observed_at) AS lastObservedAt
    FROM archive_backlinks WHERE target_host = ?`).get(targetHost) as {
      observedLinks: number;
      referringHosts: number;
      firstObservedAt: string | null;
      lastObservedAt: string | null;
    };
}

export function queryArchiveBacklinks(db: DatabaseSync, targetHost: string) {
  const summary = archiveBacklinkSummary(db, targetHost);
  const rows = db.prepare(`SELECT source, source_host AS sourceHost, target, anchor, rel,
    first_observed_at AS firstObservedAt, last_observed_at AS lastObservedAt,
    first_provenance AS firstProvenance, last_provenance AS lastProvenance
    FROM archive_backlinks WHERE target_host = ?
    ORDER BY last_observed_at DESC, source, target LIMIT 100`).all(targetHost) as {
      source: string;
      sourceHost: string;
      target: string;
      anchor: string | null;
      rel: string | null;
      firstObservedAt: string;
      lastObservedAt: string;
      firstProvenance: string;
      lastProvenance: string;
    }[];
  const links = rows.map(({ firstProvenance, lastProvenance, ...row }) => ({
    ...row,
    firstObservation: JSON.parse(firstProvenance) as Provenance,
    lastObservation: JSON.parse(lastProvenance) as Provenance,
  }));
  // Every pair retains its latest dates, so the newest dates here have complete pair counts.
  const history = db.prepare(`SELECT observed_date AS date, count(*) AS observedLinks
    FROM archive_backlink_dates WHERE target_host = ?
    GROUP BY observed_date ORDER BY observed_date DESC LIMIT ${historyLimit}`).all(targetHost) as {
      date: string;
      observedLinks: number;
    }[];
  return { source: "common-crawl-wat" as const, summary, links, history };
}
