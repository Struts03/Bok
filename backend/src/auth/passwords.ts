import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';

const N = 16384, R = 8, P = 1, LEN = 32;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((ok, fail) => scrypt(password.normalize('NFKC'), salt, LEN, { N, r: R, p: P }, (e, k) => (e ? fail(e) : ok(k))));
}

/** Format: scrypt$N$r$p$salt$hash (base64url). */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < 10) throw new Error('Lösenordet måste ha minst 10 tecken');
  const salt = randomBytes(16);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${(await derive(password, salt)).toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  // Räkna ändå när användaren saknas, så att svarstiden inte avslöjar vilka e-postadresser som finns.
  const parts = (stored ?? '').split('$');
  const salt = parts.length === 6 ? Buffer.from(parts[4]!, 'base64url') : randomBytes(16);
  const key = await derive(password, salt);
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const want = Buffer.from(parts[5]!, 'base64url');
  return want.length === key.length && timingSafeEqual(want, key);
}

export const newSessionToken = () => randomBytes(32).toString('base64url');
export const tokenHash = (t: string) => createHash('sha256').update(t).digest('hex');
