import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/sqlite-backup.mjs", import.meta.url));
const dbName = "siteradar.sqlite";
const keyName = ".secrets-key";
let root: string;
let data: string;
let bundle: string;
let source: DatabaseSync;

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000 });
  if (result.error) throw result.error;
  return result;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "siteradar-backup-test-"));
  data = join(root, "data");
  bundle = join(root, "bundle");
  mkdirSync(data);
  source = new DatabaseSync(join(data, dbName));
  source.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE users (id TEXT PRIMARY KEY);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY);
    CREATE TABLE projects (id TEXT PRIMARY KEY);
    CREATE TABLE audits (id TEXT PRIMARY KEY);
    CREATE TABLE secrets (encrypted TEXT);
    INSERT INTO users VALUES ('committed-fixture');
  `);
});

afterEach(() => {
  source.close();
  rmSync(root, { recursive: true, force: true });
});

it("captures committed WAL rows and verifies a temporary restore without changing the source", () => {
  const original = readFileSync(join(data, dbName));
  const wal = readFileSync(join(data, dbName + "-wal"));
  source.exec("BEGIN; INSERT INTO users VALUES ('uncommitted-fixture');");

  const created = run("backup", data, bundle);
  expect(created.status, created.stderr).toBe(0);
  expect(statSync(bundle).mode & 0o777).toBe(0o700);
  expect(statSync(join(bundle, dbName)).mode & 0o777).toBe(0o600);
  const restored = new DatabaseSync(join(bundle, dbName), { readOnly: true });
  try {
    expect(restored.prepare("SELECT id FROM users").all()).toEqual([{ id: "committed-fixture" }]);
  } finally {
    restored.close();
  }
  expect(existsSync(join(bundle, dbName + "-wal"))).toBe(false);

  const scratch = join(root, "scratch");
  mkdirSync(scratch);
  const verified = spawnSync(process.execPath, [script, "verify", bundle], {
    encoding: "utf8", timeout: 10_000, env: { ...process.env, TMPDIR: scratch },
  });
  expect(verified.status, verified.stderr).toBe(0);
  expect(verified.stdout).toContain("Temporary restore verified");
  expect(readdirSync(scratch)).toEqual([]);
  expect(readFileSync(join(data, dbName))).toEqual(original);
  expect(readFileSync(join(data, dbName + "-wal"))).toEqual(wal);
  expect(source.prepare("SELECT count(*) AS count FROM users").get()).toEqual({ count: 2 });
  source.exec("ROLLBACK");
});

it("refuses an existing destination and preserves its contents", () => {
  const result = run("backup", data, data);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("already exists");
  expect(source.prepare("SELECT id FROM users").get()).toEqual({ id: "committed-fixture" });
});

it("rejects missing input and wrong schema without leaving a bundle", () => {
  const missing = run("backup", join(root, "missing"), bundle);
  expect(missing.status).toBe(1);
  expect(existsSync(bundle)).toBe(false);
  source.exec("DROP TABLE sessions");
  expect(run("backup", data, bundle).stderr).toContain("missing SiteRadar table: sessions");
  expect(existsSync(bundle)).toBe(false);
});

it("requires the key for saved integrations and detects a changed key in the bundle", () => {
  source.exec("INSERT INTO secrets VALUES ('encrypted-fixture')");
  expect(run("backup", data, bundle).stderr).toContain("requires .secrets-key");
  expect(existsSync(bundle)).toBe(false);

  const key = Buffer.alloc(32, 7);
  writeFileSync(join(data, keyName), key);
  expect(run("backup", data, bundle).status).toBe(0);
  expect(statSync(join(bundle, keyName)).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(bundle, keyName))).toEqual(key);
  expect(run("verify", bundle).status).toBe(0);

  writeFileSync(join(bundle, keyName), Buffer.alloc(32, 8));
  expect(run("verify", bundle).stderr).toContain("Checksum mismatch for .secrets-key");
  expect(readFileSync(join(data, keyName))).toEqual(key);
});

it("rejects a corrupt database even if its checksum matches the manifest", () => {
  expect(run("backup", data, bundle).status).toBe(0);
  const invalid = Buffer.from("not a SQLite database");
  writeFileSync(join(bundle, dbName), invalid);
  expect(run("verify", bundle).stderr).toContain("Checksum mismatch for siteradar.sqlite");
  const manifestPath = join(bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.databaseSha256 = createHash("sha256").update(invalid).digest("hex");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const verified = run("verify", bundle);
  expect(verified.status).toBe(1);
  expect(verified.stderr).toContain("file is not a database");
});
