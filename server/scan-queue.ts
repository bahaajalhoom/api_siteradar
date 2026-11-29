import type { Audit } from '../lib/types.ts';
import { db, getAudit, saveAudit, saveProject } from './db.ts';

// Saved scans without a project ID still count against their website's quota.
const projectScan = `
  owner_id = ? AND (
    json_extract(body, '$.projectId') = ?
    OR (json_extract(body, '$.projectId') IS NULL AND (
      json_extract(body, '$.url') = ?
      OR (substr(json_extract(body, '$.url'), 1, length(?)) = ?
        AND substr(json_extract(body, '$.url'), length(?) + 1, 1) IN ('/', '?', '#'))
    ))
  )
`;

export function enqueueScan(ownerId: string, config: Audit['config'], schedule?: {
  projectId: string; dueAt: number; nextAt: number;
}) {
  const { origin, hostname } = new URL(config.url);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (schedule) {
      const changed = db.prepare("UPDATE project_monitoring SET next_at=? WHERE owner_id=? AND project_id=? AND next_at=?")
        .run(schedule.nextAt, ownerId, schedule.projectId, schedule.dueAt);
      if (!changed.changes) {
        db.exec('ROLLBACK');
        return { status: 409, error: 'Schedule changed.' };
      }
    }
    const project = db.prepare('SELECT id FROM projects WHERE owner_id = ? AND origin = ?').get(ownerId, origin);
    const projectId = typeof project?.id === 'string' ? project.id : null;
    const args = [ownerId, projectId, origin, origin, origin, origin] as const;
    const active = db.prepare(`
      SELECT id FROM audits WHERE ${projectScan} AND status IN ('queued', 'running')
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(...args);
    if (typeof active?.id === 'string') {
      const audit = getAudit(active.id);
      if (!audit) throw new Error('The active scan could not be loaded.');
      db.exec('COMMIT');
      return { status: 200, data: audit };
    }

    const createdAt = new Date().toISOString();
    const audit: Audit = {
      id: crypto.randomUUID(),
      ownerId,
      projectId: saveProject(ownerId, config),
      name: hostname,
      url: config.url,
      config,
      ...(schedule ? { scheduled: true } : {}),
      status: 'queued',
      createdAt,
      score: null,
      scores: [],
      pages: [],
      findings: [],
      events: [{ time: createdAt, message: 'Scan queued. Waiting for the worker.' }],
    };
    saveAudit(audit);
    db.exec('COMMIT');
    return { status: 201, data: audit };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
