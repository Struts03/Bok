import type { Db } from '../db/pool.js';
import { hashPassword, newSessionToken, tokenHash, verifyPassword } from './passwords.js';

export const SESSION_COOKIE = 'bok_sid';
export const SESSION_HOURS = 12;

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export async function sessionUser(db: Db, token: string): Promise<{ id: string; name: string } | null> {
  const r = await db.query(
    `SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.disabled_at IS NULL`,
    [tokenHash(token)],
  );
  return r.rows[0] ?? null;
}

/** Enkel spärr mot gissning av lösenord: högst 5 misslyckade försök per e-post och 15 minuter. */
const failures = new Map<string, number[]>();
const WINDOW = 15 * 60_000;
export function tooManyFailures(email: string, now = Date.now()) {
  const f = (failures.get(email) ?? []).filter((t) => now - t < WINDOW);
  failures.set(email, f);
  return f.length >= 5;
}
function fail(email: string) {
  failures.set(email, [...(failures.get(email) ?? []), Date.now()]);
}

export async function login(db: Db, email: string, password: string): Promise<{ token: string; user: { id: string; name: string } } | null> {
  const e = email.trim().toLowerCase();
  const u = (await db.query('SELECT id, name, password_hash FROM users WHERE lower(email) = $1 AND disabled_at IS NULL', [e])).rows[0];
  const ok = await verifyPassword(password, u?.password_hash ?? null);
  if (!u || !ok) {
    fail(e);
    return null;
  }
  failures.delete(e);
  return { token: await createSession(db, u.id), user: { id: u.id, name: u.name } };
}

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = newSessionToken();
  await db.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '${SESSION_HOURS} hours')`, [tokenHash(token), userId]);
  return token;
}

export async function logout(db: Db, token: string) {
  await db.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1', [tokenHash(token)]);
}

export async function setPassword(db: Db, userId: string, password: string) {
  await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await hashPassword(password)]);
}
