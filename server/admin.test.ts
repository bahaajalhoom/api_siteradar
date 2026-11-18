import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('admin directory and free usage', () => {
  it('uses real account, session and report data with restricted admin access', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'siteradar-admin-test-'));
    const { vi } = await import('vitest');
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('ADMIN_USER_IDS', 'owner-fixture');
    const { db, saveAudit } = await import('./db.ts');
    try {
      const { adminOverview, isAdmin, recordLogin } = await import('./admin.ts');
      const { enqueueScan } = await import('./scan-queue.ts');
      const createdAt = new Date().toISOString();
      for (const id of ['owner-fixture', 'member-fixture']) {
        db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run(id, id + '@example.test', id, 'unused', createdAt);
      }
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('valid-fixture', 'member-fixture', Date.now() + 60_000);
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('expired-fixture', 'owner-fixture', Date.now() - 60_000);
      expect(isAdmin('owner-fixture')).toBe(true);
      expect(isAdmin('member-fixture')).toBe(false);
      for (const [index, email] of [
        'ahmad.ceo@siteradar.site',
        'team@SITERADAR.SITE',
        'person@siteradar.site.evil.example',
        'person@sub.siteradar.site',
        'person@othersiteradar.site',
        'person@siteradar.site@evil.example',
        '@siteradar.site',
      ].entries()) {
        db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, 'member-fixture');
        expect(isAdmin('member-fixture')).toBe(index < 2);
      }
      db.prepare('UPDATE users SET email = ? WHERE id = ?').run('member-fixture@example.test', 'member-fixture');
      expect(isAdmin('missing')).toBe(false);
      recordLogin('member-fixture');
      recordLogin('member-fixture');

      const config = { url: 'https://example.test/', country: 'United States', language: 'English', device: 'Desktop', maxPages: 1, keywords: [], authorized: true } as const;
      const first = enqueueScan('member-fixture', { ...config, keywords: [] });
      expect(first.status).toBe(201);
      expect(first.data).toBeDefined();
      if (!first.data) throw new Error('Scan was not created');
      saveAudit({ ...first.data, status: 'completed' });
      expect(enqueueScan('member-fixture', { ...config, keywords: [] }).status).toBe(201);
      expect(enqueueScan('member-fixture', { ...config, url: 'https://second.example.test/', keywords: [] }).status).toBe(201);

      const directory = adminOverview(new URLSearchParams());
      expect(directory).toMatchObject({ view: 'users', totals: { users: 2, signedIn: 1, projects: 2, scans: 3 } });
      if (directory?.view !== 'users') throw new Error('Expected users view');
      expect(directory.items.find(user => user.id === 'member-fixture')).toMatchObject({
        createdAt, loginCount: 2, activeSessions: 1, projects: 2, scans: 3,
      });
      expect(directory.items.find(user => user.id === 'owner-fixture')).toMatchObject({ lastLoginAt: null, activeSessions: 0 });
      expect(adminOverview(new URLSearchParams({ user: 'member-fixture' }))).toMatchObject({ view: 'projects', items: expect.any(Array) });
      expect(adminOverview(new URLSearchParams({ scans: 'member-fixture' }))).toMatchObject({ view: 'scans', items: expect.any(Array) });
      expect(adminOverview(new URLSearchParams({ audit: first.data.id }))).toMatchObject({ view: 'audit', audit: { id: first.data.id } });
      expect(adminOverview(new URLSearchParams({ user: 'missing' }))).toBeNull();
      expect(JSON.stringify(directory)).not.toContain('password_hash');
      expect(JSON.stringify(directory)).not.toContain('token_hash');
    } finally {
      db.close();
      delete (globalThis as typeof globalThis & { radarDb?: unknown }).radarDb;
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
