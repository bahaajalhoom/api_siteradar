import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const databaseName = "siteradar.sqlite";
const keyName = ".secrets-key";
const manifestName = "manifest.json";
const coreTables = ["audits", "projects", "sessions", "users", "secrets"];
const sha256Pattern = /^[a-f0-9]{64}$/;
const usage = `Usage:
  node scripts/sqlite-backup.mjs backup <data-dir> <new-backup-dir>
  node scripts/sqlite-backup.mjs verify <backup-dir>

The backup bundles SQLite data and its encryption key when present.
Keep the bundle private. Verification restores into a fresh temporary directory
and removes it on exit. Both commands require explicit paths.`;

async function regularFile(path) {
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return stat;
}

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

function checkDatabase(path, readOnly) {
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA trusted_schema = OFF");
    const journalMode = db.prepare(readOnly ? "PRAGMA journal_mode" : "PRAGMA journal_mode = DELETE").get();
    if (journalMode?.journal_mode !== "delete") {
      throw new Error("Expected a standalone SQLite snapshot in DELETE journal mode.");
    }
    const integrity = db.prepare("PRAGMA integrity_check(1)").get();
    if (integrity?.integrity_check !== "ok") throw new Error("SQLite integrity check failed.");
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("SQLite foreign key check failed.");

    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
    for (const name of coreTables) {
      if (!table.get(name)) throw new Error(`Snapshot is missing SiteRadar table: ${name}`);
    }
    return Boolean(db.prepare("SELECT 1 FROM secrets LIMIT 1").get());
  } finally {
    db.close();
  }
}

async function readKey(path) {
  try {
    if ((await regularFile(path)).size !== 32) throw new Error(`${keyName} must be exactly 32 bytes.`);
    const key = await readFile(path);
    if (key.length !== 32) throw new Error(`${keyName} must be exactly 32 bytes.`);
    return key;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function createBackup(dataDir, bundleDir) {
  const sourcePath = join(dataDir, databaseName);
  await regularFile(sourcePath);
  try {
    await mkdir(bundleDir, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("Backup destination already exists.");
    throw error;
  }

  try {
    const databasePath = join(bundleDir, databaseName);
    const source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 5000 });
    try {
      await backup(source, databasePath);
    } finally {
      source.close();
    }

    const hasSecrets = checkDatabase(databasePath, false);
    const key = await readKey(join(dataDir, keyName));
    if (hasSecrets && !key) throw new Error(`Saved integration data requires ${keyName}.`);
    if (key) await writeFile(join(bundleDir, keyName), key, { mode: 0o600, flag: "wx" });
    const manifest = {
      version: 1,
      databaseSha256: await sha256(databasePath),
      keySha256: key ? createHash("sha256").update(key).digest("hex") : null,
    };
    await writeFile(join(bundleDir, manifestName), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  } catch (error) {
    await rm(bundleDir, { recursive: true, force: true });
    throw error;
  }
}

async function verifyBackup(bundleDir) {
  const manifestPath = join(bundleDir, manifestName);
  await regularFile(manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const validDigest = (value) => typeof value === "string" && sha256Pattern.test(value);
  if (manifest?.version !== 1 || !validDigest(manifest.databaseSha256) ||
    (manifest.keySha256 !== null && !validDigest(manifest.keySha256))) {
    throw new Error("Invalid backup manifest.");
  }

  const restoreDir = await mkdtemp(join(tmpdir(), "siteradar-restore-"));
  try {
    const files = [[databaseName, manifest.databaseSha256]];
    if (manifest.keySha256) files.push([keyName, manifest.keySha256]);
    for (const [name, expected] of files) {
      const original = join(bundleDir, name);
      const restored = join(restoreDir, name);
      await regularFile(original);
      await copyFile(original, restored);
      if (await sha256(restored) !== expected) throw new Error(`Checksum mismatch for ${name}.`);
    }

    const hasSecrets = checkDatabase(join(restoreDir, databaseName), true);
    const key = await readKey(join(restoreDir, keyName));
    if (hasSecrets && !key) throw new Error(`Saved integration data requires ${keyName}.`);
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }
}

const [command, ...paths] = process.argv.slice(2);
process.umask(0o077);
try {
  if (command === "backup" && paths.length === 2 && paths.every(Boolean)) {
    await createBackup(...paths);
    console.log("SQLite backup created.");
  } else if (command === "verify" && paths.length === 1 && paths[0]) {
    await verifyBackup(paths[0]);
    console.log("Temporary restore verified.");
  } else if (command === "--help" && paths.length === 0) {
    console.log(usage);
  } else {
    console.error(usage);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
