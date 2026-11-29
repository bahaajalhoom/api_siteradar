import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "./db.ts";
import { isAdminMailbox } from "./admin-email.ts";

const releaseRecovery = {
  hash: "06bcc31265bd7e03b54bec8fee3b6376f3d608214a9f08e3d6f9ec2fe69a1cda",
  expires: 1796147172894,
};

db.exec(`CREATE TABLE IF NOT EXISTS admin_recovery_claims (
  verifier_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL
)`);

export function hasAdminRecoveryGrant(userId: string) {
  return Boolean(db.prepare("SELECT 1 FROM admin_recovery_claims WHERE user_id = ?").get(userId));
}

export function canClaimAdminRecovery(email: string) {
  return isAdminMailbox(email) && Date.now() < releaseRecovery.expires &&
    !db.prepare("SELECT 1 FROM admin_recovery_claims WHERE verifier_hash = ?").get(releaseRecovery.hash);
}

export function claimAdminRecovery(email: string, userId: string, code: unknown) {
  if (typeof code !== "string" || !/^[0-9a-f]{32}$/i.test(code.trim()) || !canClaimAdminRecovery(email)) return false;
  const digest = createHash("sha256").update(code.trim().toLowerCase()).digest();
  if (!timingSafeEqual(digest, Buffer.from(releaseRecovery.hash, "hex"))) return false;
  return Boolean(db.prepare("INSERT OR IGNORE INTO admin_recovery_claims VALUES (?, ?, ?)")
    .run(releaseRecovery.hash, userId, Date.now()).changes);
}
