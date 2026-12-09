import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { annualReportDue, ink2Due } from '../src/domain/deadlines.js';
import { monthOverview } from '../src/services/overview.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

describe('tidsgränser', () => {
  it('årsredovisning och inkomstdeklaration 2', () => {
    expect(annualReportDue('2026-12-31')).toEqual({ meeting: '2027-06-30', filing: '2027-07-31' });
    expect(annualReportDue('2026-06-30')).toEqual({ meeting: '2026-12-31', filing: '2027-01-31' });
    expect(ink2Due('2026-12-31')).toBe('2027-07-01');
    expect(ink2Due('2026-04-30')).toBe('2026-11-15');
    expect(ink2Due('2026-06-30')).toBe('2026-12-15');
    expect(ink2Due('2026-08-31')).toBe('2027-01-15');
  });
});

describe('månadsöversikten', () => {
  let db: Db;
  let owner: pg.Client;
  let ledger: FakeLedger;
  const erik = { 'x-user-id': IDS.erik };
  const url = `/clients/${IDS.alfa}`;

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    ledger = new FakeLedger();
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  it('samlar moms, lön, bank och bokslut med sista dag', async () => {
    ledger.years = [{ id: '2025', from: '2025-01-01', to: '2025-12-31' }, { id: '2026', from: '2026-01-01', to: '2026-12-31' }];
    ledger.accountPlan = { 2025: [{ number: 1930, name: 'Företagskonto', ibOre: 5_000_000, sru: null }, { number: 2081, name: 'Aktiekapital', ibOre: -5_000_000, sru: null }],
      2026: [{ number: 1930, name: 'Företagskonto', ibOre: 5_000_000, sru: null }, { number: 2081, name: 'Aktiekapital', ibOre: -5_000_000, sru: null }] };
    ledger.yearVoucherList = [];
    const app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
    await app.inject({ method: 'POST', url: `${url}/ledger/sync`, headers: erik });
    for (let i = 0; i < 100; i++) {
      if ((await app.inject({ method: 'GET', url: `${url}/closing`, headers: erik })).json().sync?.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const emp = (await app.inject({ method: 'POST', url: `${url}/payroll/employees`, headers: erik,
      payload: { name: 'Erik Holm', pnr: '19850412-1230', isOwner: true, monthlySalaryOre: 4_000_000, taxPct: 30, taxOre: null } })).json().id;
    await app.inject({ method: 'POST', url: `${url}/payroll/runs`, headers: erik, payload: { payDate: '2026-11-25', items: [{ employeeId: emp, grossOre: 4_000_000, taxOre: 1_200_000 }] } });

    const r = await monthOverview(db, ledger, IDS.alfa, '2026-12-09');
    const t = (s: string) => r.tasks.find((x) => x.title.startsWith(s));
    expect(t('Arbetsgivardeklaration för november 2026')).toMatchObject({ due: '2026-12-12', level: 'todo', area: 'lon' });
    expect(t('Bokslut för 2025')).toMatchObject({ due: '2026-06-30', level: 'fail' });
    expect(t('Läs in kontoutdraget')).toMatchObject({ area: 'bank' });
    expect(t('Stäm av skattekontot')).toMatchObject({ level: 'info' });
    // Årsredovisningen för 2025 skulle in senast 31 juli 2026: inte längre en uppgift i december.
    expect(t('Årsredovisning 2025')).toBeUndefined();
    expect(r.next).toMatchObject({ due: '2026-12-12' });
    // Sena saker först.
    const lv = r.tasks.map((x) => x.level);
    expect(lv).toEqual([...lv].sort((a, b) => ['fail', 'todo', 'info', 'done'].indexOf(a) - ['fail', 'todo', 'info', 'done'].indexOf(b)));
    expect((await app.inject({ method: 'GET', url: `${url}/overview`, headers: erik })).statusCode).toBe(200);
  });
});
