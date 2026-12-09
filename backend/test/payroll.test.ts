import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { agi, defaultTax, feeRate, normalizePnr, payLine, payrollVoucher, type Employee } from '../src/domain/payroll.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

// Påhittade personnummer med rätt kontrollsiffra.
const OWNER = '198504121230', SENIOR = '195801031237', YOUNG = '200402151237';
const owner: Employee = { id: 'o', name: 'Ägaren', pnr: OWNER, isOwner: true, monthlySalaryOre: 4_000_000, taxPct: 30, taxOre: 1_165_000 };
const senior: Employee = { id: 's', name: 'Senior', pnr: SENIOR, isOwner: false, monthlySalaryOre: 2_000_000, taxPct: 25, taxOre: null };

describe('lön', () => {
  it('personnummer och avgiftssats', () => {
    expect(normalizePnr('19850412-1230')).toBe(OWNER);
    expect(normalizePnr('850412-1230')).toBe(OWNER);
    expect(normalizePnr('19850412-1231')).toBeNull();
    expect(feeRate(1985, 2026).rate).toBe(0.3142);
    expect(feeRate(1958, 2026).rate).toBe(0.1021);
    expect(feeRate(1937, 2026).rate).toBe(0);
    expect(feeRate(2004, 2026).warning).toBeTruthy();
  });

  it('skatt, avgifter, verifikation och AGI', () => {
    expect(defaultTax(owner, 4_000_000)).toBe(1_165_000);
    expect(defaultTax(owner, 4_100_000)).toBe(1_230_000);
    const a = payLine(owner, 4_000_000, 1_200_000, 2026);
    expect(a).toMatchObject({ grossOre: 4_000_000, taxOre: 1_200_000, netOre: 2_800_000, feeOre: 1_256_800 });
    const b = payLine(senior, 2_000_000, defaultTax(senior, 2_000_000), 2026);
    expect(b).toMatchObject({ taxOre: 500_000, netOre: 1_500_000, feeOre: 204_200 });
    const v = payrollVoucher('2026-03', '2026-03-25', [a, b], 1930);
    expect(v.lines).toEqual([
      { account: 7220, debitOre: 4_000_000, creditOre: 0 },
      { account: 7210, debitOre: 2_000_000, creditOre: 0 },
      { account: 7510, debitOre: 1_461_000, creditOre: 0 },
      { account: 2710, debitOre: 0, creditOre: 1_700_000 },
      { account: 2731, debitOre: 0, creditOre: 1_461_000 },
      { account: 1930, debitOre: 0, creditOre: 4_300_000 },
    ]);
    const d = v.lines.reduce((s, l) => s + l.debitOre - l.creditOre, 0);
    expect(d).toBe(0);
    const g = agi('2026-03', [a, b]);
    expect(g).toMatchObject({ due: '2026-04-12', feesOre: 1_461_000, taxOre: 1_700_000, toPayOre: 3_161_000 });
    expect(g.individuals[0]!.fields).toMatchObject({ '011': 4_000_000, '001': 1_200_000 });
    // Öre avrundas nedåt till hela kronor.
    expect(payLine(owner, 3_333_350, 1_000_099, 2026)).toMatchObject({ grossOre: 3_333_300, taxOre: 1_000_000, feeOre: 1_047_300 });
  });
});

describe('lön via API', () => {
  let db: Db;
  let pgOwner: pg.Client;
  let ledger: FakeLedger;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };
  const url = `/clients/${IDS.alfa}`;
  const y = new Date().getUTCFullYear();

  beforeEach(async () => {
    if (db) await db.end();
    if (pgOwner) await pgOwner.end();
    ({ db, owner: pgOwner } = await resetDb());
    ledger = new FakeLedger();
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
  });
  afterAll(async () => {
    await db?.end();
    await pgOwner?.end();
  });

  it('anställda, lönekörning utan dubbletter, AGI', async () => {
    const emp = (body: object) => app.inject({ method: 'POST', url: `${url}/payroll/employees`, headers: erik, payload: body });
    const base = { name: 'Erik Holm', pnr: '19850412-1230', isOwner: true, monthlySalaryOre: 4_000_000, taxPct: 30, taxOre: null };
    expect((await emp({ ...base, pnr: '19850412-1231' })).statusCode).toBe(422);
    const id = (await emp(base)).json().id;
    expect((await emp(base)).statusCode).toBe(409);
    expect((await emp({ ...base, id, pnr: '', monthlySalaryOre: 4_000_000 })).statusCode).toBe(200);

    let s = (await app.inject({ method: 'GET', url: `${url}/payroll`, headers: erik })).json();
    expect(s.employees[0].pnr).toBe('19850412-****');
    expect(JSON.stringify(s)).not.toContain('1230');
    expect(s.draft[0]).toMatchObject({ grossOre: 4_000_000, taxOre: 1_200_000 });

    const run = { payDate: `${y}-03-25`, items: [{ employeeId: id, grossOre: 4_000_000, taxOre: 1_200_000 }] };
    ledger.failNextVoucher = true;
    const r1 = (await app.inject({ method: 'POST', url: `${url}/payroll/runs`, headers: erik, payload: run })).json();
    expect(r1.status).toBe('failed');
    s = (await app.inject({ method: 'GET', url: `${url}/payroll`, headers: erik })).json();
    // Verifikationen finns redan i Fortnox, så körningen får inte slängas.
    expect((await app.inject({ method: 'DELETE', url: `${url}/payroll/runs/${s.runs[0].id}`, headers: erik })).statusCode).toBe(409);
    // Ett nytt försök, även med andra belopp, bokför de frysta raderna och hittar verifikationen.
    const r2 = (await app.inject({ method: 'POST', url: `${url}/payroll/runs`, headers: erik, payload: { ...run, items: [{ ...run.items[0], grossOre: 1 }] } })).json();
    expect(r2.status).toBe('done');
    expect(ledger.vouchers.filter((v) => v.description.startsWith(`Lön ${y}-03`))).toHaveLength(1);
    expect((await app.inject({ method: 'POST', url: `${url}/payroll/runs`, headers: erik, payload: run })).statusCode).toBe(409);

    s = (await app.inject({ method: 'GET', url: `${url}/payroll`, headers: erik })).json();
    const done = s.runs[0];
    expect(done).toMatchObject({ period: `${y}-03`, status: 'done', grossOre: 4_000_000 });
    expect(done.agi).toMatchObject({ due: `${y}-04-12`, toPayOre: 1_200_000 + 1_256_800 });
    expect(s.agiDue).toEqual([{ period: `${y}-03`, due: `${y}-04-12` }]);
    expect((await app.inject({ method: 'POST', url: `${url}/payroll/runs/${done.id}/agi-filed`, headers: erik })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/payroll/runs/${done.id}/agi-filed`, headers: erik })).statusCode).toBe(422);
    s = (await app.inject({ method: 'GET', url: `${url}/payroll`, headers: erik })).json();
    expect(s.agiDue).toEqual([]);
  });

  it('en misslyckad körning som inte finns i Fortnox kan slängas', async () => {
    const id = (await app.inject({ method: 'POST', url: `${url}/payroll/employees`, headers: erik,
      payload: { name: 'Senior', pnr: '19580103-1237', isOwner: false, monthlySalaryOre: 2_000_000, taxPct: 25, taxOre: null } })).json().id;
    ledger.lockedThrough = async () => `${y}-06-30`;
    const r = await app.inject({ method: 'POST', url: `${url}/payroll/runs`, headers: erik, payload: { payDate: `${y}-03-25`, items: [{ employeeId: id, grossOre: 2_000_000, taxOre: 500_000 }] } });
    expect(r.statusCode).toBe(422);
    const s = (await app.inject({ method: 'GET', url: `${url}/payroll`, headers: erik })).json();
    expect(s.runs[0].status).toBe('failed');
    expect((await app.inject({ method: 'DELETE', url: `${url}/payroll/runs/${s.runs[0].id}`, headers: erik })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `${url}/payroll`, headers: erik })).json().runs).toHaveLength(0);
  });
});
