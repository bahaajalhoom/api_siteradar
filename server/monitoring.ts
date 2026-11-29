import { db, getProject } from "./db.ts";
import { enqueueScan } from "./scan-queue.ts";
import type { Audit } from "../lib/types.ts";
import { validateTarget } from "./safe-fetch.ts";

const day = 86_400_000;
db.exec(`CREATE TABLE IF NOT EXISTS project_monitoring (
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  interval_days INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id, project_id)
);
CREATE INDEX IF NOT EXISTS project_monitoring_due ON project_monitoring(next_at);`);

export function monitoringSettings(owner: string, projectId: string) {
  if (!getProject(projectId, owner)) return null;
  const row = db.prepare("SELECT interval_days, next_at FROM project_monitoring WHERE owner_id=? AND project_id=?")
    .get(owner, projectId);
  return row ? { days: Number(row.interval_days), nextAt: new Date(Number(row.next_at)).toISOString() } : { days: 0, nextAt: null };
}

export function setMonitoring(owner: string, projectId: string, days: number) {
  const project = getProject(projectId, owner);
  if (!project || ![0, 1, 7, 30].includes(days)) return null;
  if (days) {
    if (project.config.authorized !== true) return null;
    validateTarget(project.config.url);
    db.prepare(`INSERT INTO project_monitoring (owner_id, project_id, interval_days, next_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(owner_id, project_id) DO UPDATE
      SET interval_days=excluded.interval_days, next_at=excluded.next_at
      WHERE project_monitoring.interval_days <> excluded.interval_days`)
      .run(owner, projectId, days, Date.now() + days * day);
  } else {
    db.prepare("DELETE FROM project_monitoring WHERE owner_id=? AND project_id=?").run(owner, projectId);
  }
  return monitoringSettings(owner, projectId);
}

// The worker lease ensures only one scheduler reads and dispatches the due rows.
// Advancing the schedule and enqueueing happen in the same SQLite transaction.
export function queueDueMonitoring(now = Date.now()) {
  const row = db.prepare(`
    SELECT s.owner_id, s.project_id, s.interval_days, s.next_at, p.config
    FROM project_monitoring s JOIN projects p ON p.id=s.project_id AND p.owner_id=s.owner_id
    WHERE s.next_at <= ?
    ORDER BY s.next_at LIMIT 1
  `).get(now);
  if (!row) return;
  const owner = String(row.owner_id);
  const projectId = String(row.project_id);
  const config = JSON.parse(String(row.config)) as Audit["config"];
  if (config.authorized !== true) {
    setMonitoring(owner, projectId, 0);
    return;
  }
  try {
    validateTarget(config.url);
  } catch {
    setMonitoring(owner, projectId, 0);
    return;
  }
  enqueueScan(owner, config, {
    projectId,
    dueAt: Number(row.next_at),
    nextAt: now + Number(row.interval_days) * day,
  });
}

function pageLabel(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

export function monitoringChanges(audit: Audit, previous: Audit, missing = new Map<string, number>()): NonNullable<Audit["monitoringChanges"]> {
  const changes: NonNullable<Audit["monitoringChanges"]> = [];
  const oldPages = new Map(previous.pages.map(page => [page.url, page]));
  const currentUrls = new Set(audit.pages.map(page => page.url));
  for (const [url, status] of missing) {
    const before = oldPages.get(url);
    if (!currentUrls.has(url) && before && before.status >= 200 && before.status < 300)
      changes.push({ kind: "missing", subject: url, after: String(status) });
  }
  for (const page of audit.pages) {
    const before = oldPages.get(page.url);
    if (!before || before.status < 200 || before.status >= 300) continue;
    if (page.status === 404 || page.status === 410) {
      changes.push({ kind: "missing", subject: page.url, after: String(page.status) });
      continue;
    }
    if (page.status < 200 || page.status >= 300) continue;
    if (before.indexable && !page.indexable) changes.push({ kind: "noindex", subject: page.url });
    if (audit.browserRendered !== previous.browserRendered) continue;
    for (const field of ["title", "description"] as const) {
      if (pageLabel(before[field]) !== pageLabel(page[field]))
        changes.push({ kind: field, subject: page.url, before: before[field], after: page[field] });
    }
  }
  if (changes.length < 50 && audit.config.country === previous.config.country &&
      audit.config.language === previous.config.language && audit.config.device === previous.config.device &&
      audit.config.city === previous.config.city) {
    const beforeRanks = new Map((previous.rankings ?? []).map(rank => [rank.phrase, rank]));
    for (const rank of audit.rankings ?? []) {
      const before = beforeRanks.get(rank.phrase);
      if (rank.error || !before || before.error || before.position == null ||
          rank.context?.locationUsed !== before.context?.locationUsed ||
          rank.context?.googleDomain !== before.context?.googleDomain) continue;
      if (rank.position !== null && rank.position - before.position >= 5) {
        changes.push({ kind: "rank", subject: rank.phrase, before: String(before.position), after: String(rank.position) });
      } else if (rank.position === null && !rank.coverageNote && rank.searched >= before.position + 5) {
        changes.push({ kind: "rank-missing", subject: rank.phrase, before: String(before.position), after: String(rank.searched) });
      }
    }
  }
  return changes.slice(0, 50);
}

export function compareMonitoredAudit(audit: Audit, missing: Map<string, number>) {
  if (!audit.ownerId || !audit.projectId) return;
  if (!audit.scheduled && !monitoringSettings(audit.ownerId, audit.projectId)?.days) return;
  const row = db.prepare(`SELECT body FROM audits WHERE owner_id=? AND status='completed'
    AND id <> ? AND created_at < ? AND json_extract(body, '$.projectId')=?
    AND json_extract(body, '$.config.url')=? AND json_extract(body, '$.config.device')=?
    ORDER BY created_at DESC LIMIT 1`).get(audit.ownerId, audit.id, audit.createdAt, audit.projectId, audit.config.url, audit.config.device);
  if (row) audit.monitoringChanges = monitoringChanges(audit, JSON.parse(String(row.body)) as Audit, missing);
}
