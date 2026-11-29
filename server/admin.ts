import { db, getAudit } from './db.ts';

db.exec(`CREATE TABLE IF NOT EXISTS account_activity (
  user_id TEXT PRIMARY KEY, last_login_at TEXT NOT NULL, login_count INTEGER NOT NULL DEFAULT 0
)`);

export function recordLogin(userId: string) {
  db.prepare(`INSERT INTO account_activity (user_id, last_login_at, login_count) VALUES (?, ?, 1)
    ON CONFLICT(user_id) DO UPDATE SET last_login_at = excluded.last_login_at, login_count = login_count + 1`)
    .run(userId, new Date().toISOString());
}

const pageSize = 30;
// The initial owner was verified against the existing production account.
// An explicit environment value overrides the default allowlist.
const adminIds = new Set((process.env.ADMIN_USER_IDS ?? "896602f3-c18d-46f0-b90a-c800b2dc988f").split(',').map(id => id.trim()).filter(Boolean));

export function isAdmin(userId: string) {
  if (adminIds.has(userId)) return true;
  const user = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
  return typeof user?.email === 'string' && /^[^\s@]+@siteradar\.site$/i.test(user.email.trim());
}

function pagination<T>(rows: T[], page: number) {
  return { items: rows.slice(0, pageSize), page, hasNext: rows.length > pageSize };
}

function userById(id: string) {
  return db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(id);
}

function projectById(id: string) {
  return db.prepare('SELECT id, name, origin, owner_id AS ownerId FROM projects WHERE id = ?').get(id);
}

export function adminOverview(query: URLSearchParams) {
  const auditId = query.get('audit');
  if (auditId) {
    const ownerId = db.prepare('SELECT owner_id FROM audits WHERE id = ?').get(auditId)?.owner_id;
    const owner = typeof ownerId === 'string' ? userById(ownerId) : null;
    if (!owner) return null;
    const audit = getAudit(auditId);
    if (!audit) return null;
    const project = audit.projectId ? projectById(audit.projectId) : null;
    return { view: 'audit' as const, owner, project: project?.ownerId === ownerId ? project : null, audit };
  }

  const rawPage = Number(query.get('page') ?? 1);
  const page = Number.isSafeInteger(rawPage) && rawPage >= 1 && rawPage <= 100_000 ? rawPage : 1;
  const offset = (page - 1) * pageSize;
  const projectId = query.get('project');
  const scansFor = query.get('scans');
  if (projectId || scansFor) {
    const project = projectId ? projectById(projectId) : null;
    if (projectId && !project) return null;
    const ownerId = project?.ownerId ?? scansFor;
    if (typeof ownerId !== 'string') return null;
    const owner = userById(ownerId);
    if (!owner) return null;
    const rows = db.prepare(`
      SELECT id, status, created_at AS createdAt, json_extract(body, '$.url') AS url,
             json_extract(body, '$.score') AS score,
             json_array_length(body, '$.pages') AS pages, json_array_length(body, '$.findings') AS findings
      FROM audits WHERE owner_id = ? ${projectId ? "AND json_extract(body, '$.projectId') = ?" : ''}
      ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(ownerId, ...(projectId ? [projectId] : []), pageSize + 1, offset);
    return { view: 'scans' as const, owner, project, ...pagination(rows, page) };
  }

  const userId = query.get('user');
  if (userId) {
    const owner = userById(userId);
    if (!owner) return null;
    const rows = db.prepare(`
      SELECT p.id, p.name, p.origin,
             (SELECT COUNT(*) FROM audits a WHERE a.owner_id = p.owner_id
              AND json_extract(a.body, '$.projectId') = p.id) AS scans
      FROM projects p WHERE p.owner_id = ?
      ORDER BY p.created_at DESC, p.id DESC LIMIT ? OFFSET ?
    `).all(userId, pageSize + 1, offset);
    return { view: 'projects' as const, owner, ...pagination(rows, page) };
  }

  const rows = db.prepare(`
    SELECT u.id, u.name, u.email, u.created_at AS createdAt,
           (SELECT last_login_at FROM account_activity WHERE user_id = u.id) AS lastLoginAt,
           COALESCE((SELECT login_count FROM account_activity WHERE user_id = u.id), 0) AS loginCount,
           (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS activeSessions,
           (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id) AS projects,
           (SELECT COUNT(*) FROM audits a WHERE a.owner_id = u.id) AS scans
    FROM users u ORDER BY u.created_at DESC, u.id DESC LIMIT ? OFFSET ?
  `).all(Date.now(), pageSize + 1, offset);
  const totals = db.prepare(`SELECT
    (SELECT COUNT(*) FROM users) AS users,
    (SELECT COUNT(DISTINCT user_id) FROM sessions WHERE expires_at > ?) AS signedIn,
    (SELECT COUNT(*) FROM projects) AS projects,
    (SELECT COUNT(*) FROM audits) AS scans`).get(Date.now());
  return { view: 'users' as const, totals, ...pagination(rows, page) };
}
