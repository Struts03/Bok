import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import { hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { setPassword } from '../src/auth/sessions.js';
import type { Db } from '../src/db/pool.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

let db: Db;
let owner: pg.Client;
let app: ReturnType<typeof buildApp>;
const PW = 'ett-långt-lösenord';

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  await setPassword(db, IDS.erik, PW);
  app = buildApp({ db, store: await tempStore(), ledgerFor: () => new FakeLedger(), stateSecret: 's', secureCookies: true });
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

async function loginCookie(email = 'erik@example.test', password = PW) {
  const r = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
  return { r, cookie: String(r.headers['set-cookie'] ?? '').split(';')[0] };
}

describe('inloggning', () => {
  it('lösenord sparas som scrypt och kontrolleras', async () => {
    const h = await hashPassword(PW);
    expect(h).toMatch(/^scrypt\$/);
    expect(await verifyPassword(PW, h)).toBe(true);
    expect(await verifyPassword('fel-lösenord-här', h)).toBe(false);
    expect(await verifyPassword(PW, null)).toBe(false);
    await expect(hashPassword('kort')).rejects.toThrow(/minst 10/);
  });

  it('inloggning ger en HttpOnly-kaka som räcker för API:t', async () => {
    const { r, cookie } = await loginCookie('ERIK@example.test');
    expect(r.statusCode).toBe(200);
    expect(r.headers['set-cookie']).toMatch(/HttpOnly; SameSite=Lax; Max-Age=43200; Secure/);
    const me = await app.inject({ method: 'GET', url: '/me', headers: { cookie } });
    expect(me.json().user.name).toBe('Erik H.');
    expect(me.json().clients.map((c: { name: string }) => c.name)).toEqual(['Beta Bygg & Montage AB', 'Klient Alfa AB']);
  });

  it('fel lösenord ger 401 och efter fem försök spärr', async () => {
    // Sara har inget lösenord, så alla försök misslyckas. Spärren gäller per e-post.
    for (let i = 0; i < 5; i++) expect((await loginCookie('sara@example.test', 'fel-fel-fel')).r.statusCode).toBe(401);
    expect((await loginCookie('sara@example.test', 'fel-fel-fel')).r.statusCode).toBe(429);
    expect((await loginCookie()).r.statusCode).toBe(200);
  });

  it('ändrande anrop med kaka kräver x-bok (CSRF-skydd)', async () => {
    const { cookie } = await loginCookie();
    const payload = { orgnr: '556677-8899', name: 'Nordisk Kontorsservice AB' };
    const without = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/suppliers`, headers: { cookie }, payload });
    expect(without.statusCode).toBe(403);
    const withH = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/suppliers`, headers: { cookie, 'x-bok': '1' }, payload });
    expect(withH.statusCode).toBe(201);
  });

  it('utloggning gör kakan ogiltig, och x-user-id godtas inte i drift', async () => {
    const { cookie } = await loginCookie();
    await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie, 'x-bok': '1' } });
    expect((await app.inject({ method: 'GET', url: '/me', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/me', headers: { 'x-user-id': IDS.erik } })).statusCode).toBe(401);
  });

  it('arbetsytan och pdf.js serveras med säkerhetsrubriker', async () => {
    const r = await app.inject({ method: 'GET', url: '/' });
    expect(r.headers['content-type']).toMatch(/text\/html/);
    expect(r.headers['content-security-policy']).toMatch(/default-src 'self'/);
    expect((await app.inject({ method: 'GET', url: '/vendor/pdf.worker.mjs' })).statusCode).toBe(200);
  });
});
