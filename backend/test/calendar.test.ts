import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { recurringDeadlines, toIcs } from '../src/domain/calendar.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

describe('tidsgränser i kalendern', () => {
  it('moms, skattekontot och årets uppgifter ett år framåt', () => {
    const ev = recurringDeadlines({ today: '2026-12-09', clientId: 'c1', vatKind: 'quarter', hasEmployees: false, yearEnds: ['2025-12-31', '2026-12-31'] });
    const moms = ev.filter((e) => e.uid.startsWith('moms-'));
    expect(moms.map((e) => [e.uid, e.date])).toEqual([
      ['moms-2026-07-01', '2026-11-12'], ['moms-2026-10-01', '2027-02-12'], ['moms-2027-01-01', '2027-05-12'],
      ['moms-2027-04-01', '2027-08-17'], ['moms-2027-07-01', '2027-11-12'],
    ]);
    const skatt = ev.filter((e) => e.uid.startsWith('skatt-'));
    expect(skatt[0]).toMatchObject({ date: '2026-12-12', title: 'Betalning till skattekontot (F-skatt)' });
    expect(skatt.find((e) => e.date.startsWith('2027-01'))!.date).toBe('2027-01-17');
    expect(ev.filter((e) => /^(stamma|arsred|ink2)-/.test(e.uid)).map((e) => [e.uid, e.date])).toEqual([
      ['stamma-2026-12-31', '2027-06-30'], ['ink2-2026-12-31', '2027-07-01'], ['arsred-2026-12-31', '2027-07-31'],
    ]);
    const lon = recurringDeadlines({ today: '2026-12-09', clientId: 'c1', vatKind: 'month', hasEmployees: true, yearEnds: [] });
    expect(lon.find((e) => e.uid === 'agi-2026-12')).toMatchObject({ date: '2027-01-17', title: 'Arbetsgivardeklaration för december 2026 och betalning till skattekontot' });
  });

  it('skriver giltig iCalendar med heldagar, påminnelser och vikta rader', () => {
    const ics = toIcs([{ uid: 'moms-2026-10-01', date: '2027-02-12', title: 'Moms kvartal 4 2026 (okt–dec): deklarera och betala', detail: 'Rad ett;\nrad två, med komma', href: '#/k/c1/moms/2026-10-01', remindDays: 5 }],
      { name: 'Bok: Klient Alfa AB', baseUrl: 'https://bok.example', now: new Date('2026-12-09T10:00:00Z') });
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('DTSTART;VALUE=DATE:20270212\r\nDTEND;VALUE=DATE:20270213');
    expect(ics).toContain('UID:moms-2026-10-01@bok.example');
    expect(ics).toContain('TRIGGER:-P4DT15H');
    expect(ics).toContain('TRIGGER:PT9H');
    expect(ics.replace(/\r\n /g, '')).toContain(String.raw`Rad ett\;\nrad två\, med komma`);
    for (const line of ics.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(ics.replace(/\r\n /g, '')).toContain('URL:https://bok.example/#/k/c1/moms/2026-10-01');
  });
});

describe('kalenderlänken', () => {
  let db: Db;
  let owner: pg.Client;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => new FakeLedger(), stateSecret: 'test-secret' });
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  it('skapas, hämtas utan inloggning, och slutar fungera när en ny skapas', async () => {
    expect((await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/calendar`, headers: erik })).json()).toEqual({ active: false });
    const a = (await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/calendar`, headers: { ...erik, host: 'bok.example', 'x-forwarded-proto': 'https' } })).json();
    expect(a.url).toMatch(/^https:\/\/bok\.example\/cal\/[\w-]{32}\.ics$/);
    expect(a.webcal.startsWith('webcal://bok.example/cal/')).toBe(true);
    const path = new URL(a.url).pathname;
    const r = await app.inject({ method: 'GET', url: path, headers: { host: 'bok.example', 'x-forwarded-proto': 'https' } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/calendar/);
    expect(r.body).toContain('X-WR-CALNAME:Bok: ');
    expect(r.body).toMatch(/SUMMARY:Moms /);
    // Bara hashen sparas.
    const stored = (await owner.query('SELECT token_hash, last_fetched_at FROM calendar_feeds')).rows[0];
    expect(path).not.toContain(stored.token_hash);
    expect(stored.last_fetched_at).not.toBeNull();

    // Ny länk: den gamla slutar fungera.
    await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/calendar`, headers: erik });
    expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/cal/inte-en-nyckel.ics' })).statusCode).toBe(404);
    // Avstängd: ingen länk fungerar.
    await app.inject({ method: 'DELETE', url: `/clients/${IDS.alfa}/calendar`, headers: erik });
    expect((await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/calendar`, headers: erik })).json()).toEqual({ active: false });
  });

  it('en annan användares bolag går inte att skapa en länk för', async () => {
    const r = await app.inject({ method: 'POST', url: `/clients/${IDS.beta}/calendar`, headers: { 'x-user-id': IDS.sara } });
    expect([403, 404]).toContain(r.statusCode);
  });
});
