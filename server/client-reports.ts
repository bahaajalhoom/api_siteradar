import { createHash, randomBytes } from "node:crypto";
import { db, getProject } from "./db.ts";
import type { Audit } from "../lib/types.ts";

const shareFormat = /^sr_report_[A-Za-z0-9_-]{43}$/;
const hash = (key: string) => createHash("sha256").update(key).digest("hex");

db.exec(`CREATE TABLE IF NOT EXISTS client_report_keys (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
  label TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS client_report_owner ON client_report_keys(owner_id, project_id, expires_at);`);

export function reportKeys(owner: string, projectId: string, now = Date.now()) {
  if (!getProject(projectId, owner)) return null;
  return db.prepare(`SELECT id, label, expires_at AS expiresAt FROM client_report_keys
    WHERE owner_id=? AND project_id=? AND expires_at>? ORDER BY expires_at DESC LIMIT 10`)
    .all(owner, projectId, now).map(key => ({
      id: String(key.id), label: String(key.label), expiresAt: new Date(Number(key.expiresAt)).toISOString(),
    }));
}

export function createReportKey(owner: string, projectId: string, label: string, now = Date.now()) {
  if (!getProject(projectId, owner)) return null;
  db.prepare("DELETE FROM client_report_keys WHERE owner_id=? AND project_id=? AND expires_at <= ?").run(owner, projectId, now);
  const key = `sr_report_${randomBytes(32).toString("base64url")}`;
  const expiry = now + 30 * 86_400_000;
  const result = db.prepare(`INSERT INTO client_report_keys (id, owner_id, project_id, label, key_hash, expires_at)
    SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM client_report_keys WHERE owner_id=? AND project_id=? AND expires_at>?) < 10`)
    .run(crypto.randomUUID(), owner, projectId, label, hash(key), expiry, owner, projectId, now);
  if (!result.changes) return { limitReached: true as const };
  return { key, expiresAt: new Date(expiry).toISOString() };
}

export function revokeReportKey(owner: string, projectId: string, id: string) {
  return !!db.prepare("DELETE FROM client_report_keys WHERE id=? AND owner_id=? AND project_id=?").run(id, owner, projectId).changes;
}

export function readClientReport(key: string, now = Date.now()) {
  if (!shareFormat.test(key)) return null;
  const grant = db.prepare(`SELECT k.owner_id, k.project_id FROM client_report_keys k
    JOIN projects p ON p.id=k.project_id AND p.owner_id=k.owner_id
    WHERE k.key_hash=? AND k.expires_at>?`).get(hash(key), now);
  if (!grant) return null;
  const project = getProject(String(grant.project_id), String(grant.owner_id));
  if (!project) return null;
  const reports = db.prepare(`SELECT body FROM audits WHERE owner_id=? AND status='completed'
    AND json_extract(body, '$.projectId')=? ORDER BY created_at DESC LIMIT 12`)
    .all(String(grant.owner_id), project.id)
    .map(row => {
      const audit = JSON.parse(String(row.body)) as Audit;
      const v2 = audit.auditV2?.mode === "visible" ? audit.auditV2 : undefined;
      return {
        completedAt: audit.completedAt ?? audit.createdAt,
        score: v2 ? v2.overall.score : audit.score,
        pages: audit.pages.length,
        findings: v2 ? v2.checks.filter(check => check.status === "observed" || check.status === "needs_review").length : audit.findings.length,
        scores: v2 ? v2.categories.map(({ category, score }) => ({ category, value: score }))
          : audit.scores.map(({ category, value }) => ({ category, value })),
        auditVersion: v2 ? "2" : "legacy",
        ruleVersion: v2?.ruleVersion ?? null,
        scoreState: v2?.overall.state ?? null,
        scheduled: audit.scheduled === true,
      };
    });
  return { origin: project.origin, name: project.name, reports };
}
