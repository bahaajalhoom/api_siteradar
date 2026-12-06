import type { DatabaseSync } from "node:sqlite";
import { safeFetch, validateTarget } from "./safe-fetch.ts";

const intervals = [15, 30, 60] as const;
type Interval = typeof intervals[number];
const minute = 60_000;
const sampleLimit = 96;
const ownerLimit = 10;
const instanceLimit = 100;

export type UptimeControl = { enabled: false } | { enabled: true; consent: true; minutes: Interval };
export type UptimeOutcome = "up" | "http_error" | "unavailable" | "timeout";
export type UptimeSample = { at: string; outcome: UptimeOutcome; httpStatus: number | null; durationMs: number };
export type UptimeSchedule = { enabled: boolean; minutes: Interval | null; nextAt: string | null; samples: UptimeSample[] };
type SQLiteRow = Record<string, unknown>;

function monitorTarget(project: SQLiteRow) {
  try {
    const config: { authorized?: unknown; url?: unknown } = JSON.parse(String(project.config));
    if (config?.authorized !== true || typeof config.url !== "string") return null;
    const origin = validateTarget(String(project.origin)).origin;
    if (validateTarget(config.url).origin !== origin) return null;
    // Check only the saved project's homepage. Do not send query strings or arbitrary user-provided paths.
    return { origin, url: origin + "/" };
  } catch { return null; }
}

function timestamp(value: number) {
  return new Date(value).toISOString();
}

export function createUptimeMonitor(database: DatabaseSync, options: {
  request?: typeof safeFetch;
  clock?: () => number;
  deadlineMs?: number;
} = {}) {
  const clock = options.clock ?? Date.now;
  const request = options.request ?? safeFetch;
  const deadlineMs = Math.max(1, Math.min(15_000, options.deadlineMs ?? 15_000));
  let busy = false;
  // Explicit factory only: importing this module never opens a database or changes an existing schema.
  database.exec(`
    CREATE TABLE IF NOT EXISTS uptime_schedules (
      owner_id TEXT NOT NULL, project_id TEXT NOT NULL, enabled INTEGER NOT NULL,
      minutes INTEGER NOT NULL, due_at INTEGER, revision INTEGER NOT NULL, origin TEXT NOT NULL,
      PRIMARY KEY(owner_id,project_id)
    );
    CREATE INDEX IF NOT EXISTS uptime_schedules_due ON uptime_schedules(enabled,due_at);
    CREATE TABLE IF NOT EXISTS uptime_samples (
      owner_id TEXT NOT NULL, project_id TEXT NOT NULL, checked_at INTEGER NOT NULL,
      outcome TEXT NOT NULL, status INTEGER, duration_ms INTEGER NOT NULL,
      PRIMARY KEY(owner_id,project_id,checked_at)
    );
  `);

  const project = (owner: string, projectId: string) => database.prepare(
    "SELECT origin,config FROM projects WHERE id=? AND owner_id=?",
  ).get(projectId, owner) as SQLiteRow | undefined;

  function get(owner: string, projectId: string): UptimeSchedule | null {
    if (!project(owner, projectId)) return null;
    const row = database.prepare("SELECT enabled,minutes,due_at FROM uptime_schedules WHERE owner_id=? AND project_id=?").get(owner, projectId);
    const rows = database.prepare(`SELECT checked_at,outcome,status,duration_ms FROM uptime_samples
      WHERE owner_id=? AND project_id=? ORDER BY checked_at DESC LIMIT ${sampleLimit}`).all(owner, projectId);
    return { enabled: row?.enabled === 1, minutes: row ? Number(row.minutes) as Interval : null,
      nextAt: typeof row?.due_at === "number" ? timestamp(row.due_at) : null,
      samples: rows.map(row => ({ at: timestamp(Number(row.checked_at)), outcome: String(row.outcome) as UptimeOutcome,
        httpStatus: row.status === null ? null : Number(row.status), durationMs: Number(row.duration_ms) })) };
  }

  function pause(owner: string, projectId: string, revision?: number) {
    const sql = `UPDATE uptime_schedules SET enabled=0,due_at=NULL,revision=revision+1
      WHERE owner_id=? AND project_id=? AND enabled=1`;
    if (revision === undefined) database.prepare(sql).run(owner, projectId);
    else database.prepare(sql + " AND revision=?").run(owner, projectId, revision);
  }

  function configure(owner: string, projectId: string, control: UptimeControl) {
    const site = project(owner, projectId);
    if (!site) return null;
    if (control.enabled === false) {
      pause(owner, projectId);
      return get(owner, projectId);
    }
    const permitted = monitorTarget(site);
    if (control.enabled !== true || control.consent !== true || !intervals.includes(control.minutes) || !permitted) return null;
    const { minutes } = control;
    const current = database.prepare("SELECT enabled,minutes,origin FROM uptime_schedules WHERE owner_id=? AND project_id=?").get(owner, projectId);
    if (current?.enabled === 1 && current.minutes === minutes && current.origin === permitted.origin) return get(owner, projectId);
    const result = database.prepare(`
      INSERT INTO uptime_schedules (owner_id,project_id,enabled,minutes,due_at,revision,origin)
      SELECT ?,?,1,?,?,1,? WHERE
        EXISTS(SELECT 1 FROM uptime_schedules WHERE owner_id=? AND project_id=? AND enabled=1)
        OR (
          (SELECT count(*) FROM uptime_schedules s JOIN projects p ON p.id=s.project_id AND p.owner_id=s.owner_id
             WHERE s.enabled=1 AND s.owner_id=?) < ${ownerLimit}
          AND (SELECT count(*) FROM uptime_schedules s JOIN projects p ON p.id=s.project_id AND p.owner_id=s.owner_id
             WHERE s.enabled=1) < ${instanceLimit}
        )
      ON CONFLICT(owner_id,project_id) DO UPDATE SET enabled=1,minutes=excluded.minutes,due_at=excluded.due_at,
        revision=uptime_schedules.revision+1,origin=excluded.origin`).run(owner,projectId,minutes,clock() + minutes * minute,permitted.origin,owner,projectId,owner);
    return result.changes ? get(owner, projectId) : null;
  }

  function save(owner: string, projectId: string, revision: number, target: string, checkedAt: number, result: UptimeSample) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const site = project(owner, projectId);
      if (!site || monitorTarget(site)?.origin !== target) {
        pause(owner, projectId, revision);
        database.exec("COMMIT");
        return false;
      }
      const update = database.prepare(`
        INSERT OR IGNORE INTO uptime_samples (owner_id,project_id,checked_at,outcome,status,duration_ms)
        SELECT ?,?,?,?,?,? WHERE EXISTS(
          SELECT 1 FROM uptime_schedules WHERE owner_id=? AND project_id=? AND enabled=1 AND revision=?
        )`).run(owner, projectId, checkedAt, result.outcome, result.httpStatus, result.durationMs, owner, projectId, revision);
      if (update.changes) database.prepare(`DELETE FROM uptime_samples WHERE owner_id=? AND project_id=?
        AND checked_at NOT IN (SELECT checked_at FROM uptime_samples WHERE owner_id=? AND project_id=?
          ORDER BY checked_at DESC LIMIT ${sampleLimit})`).run(owner,projectId,owner,projectId);
      database.exec("COMMIT");
      return Boolean(update.changes);
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  // A single call checks at most one due site. Claims advance the next timestamp atomically, before networking.
  async function tick(): Promise<{ owner: string; projectId: string; sample: UptimeSample } | null> {
    if (busy) return null;
    const checkedAt = clock();
    const row = database.prepare(`SELECT s.owner_id,s.project_id,s.minutes,s.due_at,s.revision,s.origin AS approved_origin,p.origin,p.config
      FROM uptime_schedules s JOIN projects p ON p.id=s.project_id AND p.owner_id=s.owner_id
      WHERE s.enabled=1 AND s.due_at<=? ORDER BY s.due_at,s.owner_id,s.project_id LIMIT 1`).get(checkedAt);
    if (!row) return null;
    const owner = String(row.owner_id), projectId = String(row.project_id), revision = Number(row.revision);
    const target = monitorTarget(row);
    if (!target || target.origin !== row.approved_origin) { pause(owner, projectId, revision); return null; }
    const claim = database.prepare(`UPDATE uptime_schedules SET due_at=?
      WHERE owner_id=? AND project_id=? AND enabled=1 AND revision=? AND due_at=?`)
      .run(checkedAt + Number(row.minutes) * minute,owner,projectId,revision,Number(row.due_at));
    if (!claim.changes) return null;

    busy = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = Promise.resolve().then(() => request(target.url, target.origin, 0, () => !stopped));
    // If the DNS/HTTP operation does not settle by the outer deadline, do not start another check until it does.
    void probe.then(() => { busy = false; }, () => { busy = false; });
    const deadline = Symbol();
    let outcome: UptimeOutcome = "unavailable";
    let httpStatus: number | null = null;
    try {
      const result = await Promise.race([probe, new Promise<typeof deadline>(resolve => {
        timer = setTimeout(() => { stopped = true; resolve(deadline); }, deadlineMs);
      })]);
      if (result === deadline) outcome = "timeout";
      else if (Number.isInteger(result.status) && result.status >= 100 && result.status <= 599) {
        httpStatus = result.status;
        outcome = result.status >= 200 && result.status < 300 ? "up" : "http_error";
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/^(?:Request timed out after|Request exceeded the)/.test(message)) outcome = "timeout";
    } finally {
      stopped = true;
      if (timer) clearTimeout(timer);
    }
    const sample = { at: timestamp(checkedAt), outcome, httpStatus, durationMs: Math.max(0, clock() - checkedAt) };
    return save(owner, projectId, revision, target.origin, checkedAt, sample) ? { owner, projectId, sample } : null;
  }

  return { get, configure, tick };
}
