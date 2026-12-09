import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { k10 } from '../src/domain/owner.js';
import { defaultK10Year, k10Report } from '../src/services/k10.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

describe('K10', () => {
  const base = { ownershipPct: 100, salariesPrevOre: 0, ownSalaryPrevOre: 0, savedOre: 10_000_000, interestSpaceOre: 0, municipalPct: 32 };

  it('utdelning inom gränsbeloppet, och det som sparas till nästa år', () => {
    // 2026: 4 × 80 600 kr = 322 400 kr, plus 100 000 kr sparat.
    const r = k10(2026, { ...base, dividendOre: 30_000_000 });
    expect(r.limit).toMatchObject({ baseOre: 32_240_000, wageOre: 0, savedOre: 10_000_000, totalOre: 42_240_000 });
    expect(r).toMatchObject({ withinLimitOre: 30_000_000, taxWithinLimitOre: 6_000_000, asWorkOre: 0, savedNextOre: 12_240_000 });
  });

  it('utdelning över gränsbeloppet beskattas som tjänst, och inget sparas', () => {
    const r = k10(2026, { ...base, savedOre: 0, dividendOre: 50_000_000 });
    expect(r).toMatchObject({ withinLimitOre: 32_240_000, asWorkOre: 17_760_000, asCapitalHighOre: 0, savedNextOre: 0 });
    expect(r.taxAsWorkApproxOre).toBe(Math.round(17_760_000 * 0.32));
  });

  it('gäller från 2026, och rätt år visas', () => {
    expect(() => k10(2025, { ...base, dividendOre: 0 })).toThrow(/tidigare 3:12-reglerna/);
    expect(defaultK10Year('2027-03-10')).toBe(2026);
    expect(defaultK10Year('2026-12-09')).toBe(2026);
    expect(defaultK10Year('2027-06-01')).toBe(2027);
  });
});

describe('K10 på bokföringen', () => {
  let db: Db;
  let owner: pg.Client;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };
  const url = `/clients/${IDS.alfa}`;

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    const ledger = new FakeLedger();
    ledger.years = [{ id: '2025', from: '2025-01-01', to: '2025-12-31' }, { id: '2026', from: '2026-01-01', to: '2026-12-31' }];
    const plan = [{ number: 1930, name: 'Företagskonto', ibOre: 50_000_000, sru: null }, { number: 2091, name: 'Balanserad vinst', ibOre: -50_000_000, sru: null }];
    ledger.accountPlan = { '2025': plan, '2026': plan };
    ledger.yearVoucherList = [
      // 2025: ägarens lön 700 000 kr.
      { externalId: 'L1', date: '2025-06-25', description: 'Lön', referenceType: 'MANUAL', rows: [{ account: 7220, debitOre: 70_000_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 70_000_000 }] },
      // 2026: utdelning beslutad och utbetald, 300 000 kr.
      { externalId: 'U1', date: '2026-05-20', description: 'Utdelning beslut', referenceType: 'MANUAL', rows: [{ account: 2091, debitOre: 30_000_000, creditOre: 0 }, { account: 2898, debitOre: 0, creditOre: 30_000_000 }] },
      { externalId: 'U2', date: '2026-05-28', description: 'Utdelning utbetald', referenceType: 'MANUAL', rows: [{ account: 2898, debitOre: 30_000_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 30_000_000 }] },
    ];
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
    await app.inject({ method: 'POST', url: `${url}/ledger/sync`, headers: erik });
    for (let i = 0; i < 100; i++) {
      if ((await app.inject({ method: 'GET', url: `${url}/closing`, headers: erik })).json().sync?.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  it('läser löneunderlaget och utdelningen, och utdelningen kan anges för hand', async () => {
    await app.inject({ method: 'PUT', url: `${url}/owner`, headers: erik,
      payload: { ownershipPct: 100, savedOre: 5_000_000, interestSpaceOre: 0, municipalPct: 32, breakpointOre: 66_000_000, profitOre: null, needNetOre: null } });
    const r = await k10Report(db, IDS.alfa, 2026, '2026-12-09');
    expect(r.available).toBe(true);
    if (!r.available) return;
    expect(r.basis).toMatchObject({ salariesOre: 70_000_000, ownSalaryOre: 70_000_000 });
    // 50 % av (700 000 − 8 × 80 600) = 27 600 kr.
    expect(r.k10.limit).toMatchObject({ baseOre: 32_240_000, wageOre: 2_760_000, savedOre: 5_000_000, totalOre: 40_000_000 });
    expect(r.k10).toMatchObject({ dividendOre: 30_000_000, savedNextOre: 10_000_000 });
    expect(r.dividend.manual).toBe(false);

    const s = (await app.inject({ method: 'PUT', url: `${url}/k10/2026`, headers: erik, payload: { dividendOre: 45_000_000 } })).json();
    expect(s.k10).toMatchObject({ dividendOre: 45_000_000, withinLimitOre: 40_000_000, asWorkOre: 5_000_000, savedNextOre: 0 });
    expect(s.dividend).toMatchObject({ manual: true, updatedBy: 'Erik H.' });
    expect(s.warnings.join(' ')).toMatch(/större än gränsbeloppet/);
    // Tomt: läses ur bokföringen igen.
    expect((await app.inject({ method: 'PUT', url: `${url}/k10/2026`, headers: erik, payload: { dividendOre: null } })).json().k10.dividendOre).toBe(30_000_000);
    // Före 2026: förklaring i stället för siffror.
    expect((await app.inject({ method: 'GET', url: `${url}/k10?year=2025`, headers: erik })).json()).toMatchObject({ available: false });
    expect((await app.inject({ method: 'PUT', url: `${url}/k10/2025`, headers: erik, payload: { dividendOre: 1 } })).statusCode).toBe(422);
  });
});
