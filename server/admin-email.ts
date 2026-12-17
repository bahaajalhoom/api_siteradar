import { createHash, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import { db } from "./db.ts";

const minute = 60_000;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

db.exec(`CREATE TABLE IF NOT EXISTS admin_email_sessions (
  session_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  code_hash TEXT,
  sent_at INTEGER NOT NULL,
  code_expires_at INTEGER NOT NULL,
  verified_until INTEGER NOT NULL DEFAULT 0
)`);

export const ownerMailbox = "ahmad.ceo@siteradar.site";

export function isAdminMailbox(email: string) {
  return email.trim().toLowerCase() === ownerMailbox;
}

function smtpSettings() {
  const host = process.env.ADMIN_SMTP_HOST?.trim();
  const user = process.env.ADMIN_SMTP_USER?.trim();
  const pass = process.env.ADMIN_SMTP_PASSWORD;
  const port = Number(process.env.ADMIN_SMTP_PORT ?? 465);
  return host && user && pass && [465, 587].includes(port) ? { host, user, pass, port } : null;
}

export function canVerifyAdminEmail(email: string) {
  return isAdminMailbox(email) && smtpSettings() !== null;
}

export function hasVerifiedAdminEmail(sessionHash: string, userId: string, email: string) {
  if (!canVerifyAdminEmail(email)) return false;
  return Boolean(db.prepare(`SELECT 1 FROM admin_email_sessions
    WHERE session_hash = ? AND user_id = ? AND email = ? AND verified_until > ?`)
    .get(sessionHash, userId, email, Date.now()));
}

export async function sendAdminEmailCode(sessionHash: string, userId: string, email: string) {
  const settings = smtpSettings();
  if (!settings || !isAdminMailbox(email)) return "unavailable";
  const now = Date.now();
  const code = randomBytes(16).toString("hex");
  db.prepare("DELETE FROM admin_email_sessions WHERE sent_at < ? AND verified_until <= ?")
    .run(now - 60 * minute, now);
  const reservation = db.prepare(`INSERT INTO admin_email_sessions
    (session_hash, user_id, email, code_hash, sent_at, code_expires_at)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE (SELECT count(*) FROM admin_email_sessions WHERE sent_at > ?) < 30
      AND NOT EXISTS (SELECT 1 FROM admin_email_sessions WHERE email = ? AND sent_at > ?)
    ON CONFLICT(session_hash) DO UPDATE SET
      code_hash = excluded.code_hash, sent_at = excluded.sent_at, code_expires_at = excluded.code_expires_at`)
    .run(sessionHash, userId, email, digest(code), now, now + 10 * minute, now - 60 * minute, email, now - minute);
  if (!reservation.changes) return "rate-limited";
  try {
    const transport = nodemailer.createTransport({
      host: settings.host, port: settings.port, secure: settings.port === 465, requireTLS: true,
      auth: { user: settings.user, pass: settings.pass },
      connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 12000,
      disableFileAccess: true, disableUrlAccess: true,
    });
    await transport.sendMail({
      from: { name: "SiteRadar", address: settings.user },
      to: { name: "", address: email },
      subject: "SiteRadar admin verification code",
      text: `Enter this code in your current SiteRadar admin session. It expires in 10 minutes.\n\n${code}\n\nIf you did not request it, ignore this email.`,
    });
    return "sent";
  } catch {
    return "delivery-failed";
  }
}

export function verifyAdminEmailCode(sessionHash: string, userId: string, email: string, code: unknown) {
  if (!canVerifyAdminEmail(email) || typeof code !== "string" || !/^[0-9a-f]{32}$/i.test(code.trim())) return false;
  const now = Date.now();
  return Boolean(db.prepare(`UPDATE admin_email_sessions SET code_hash = NULL, verified_until = ?
    WHERE session_hash = ? AND user_id = ? AND email = ? AND code_hash = ? AND code_expires_at > ?`)
    .run(now + 12 * 60 * minute, sessionHash, userId, email, digest(code.trim().toLowerCase()), now).changes);
}
