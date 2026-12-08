import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { dividendTax, salaryPlan, limit, salaryTax, scenario, type OwnerInputs } from '../src/domain/owner.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

const inputs: OwnerInputs = { ownershipPct: 100, savedOre: 0, interestSpaceOre: 0, municipalPct: 32, breakpointOre: 66_000_000, profitOre: null, needNetOre: null };

describe('3:12', () => {
  it('gränsbelopp: grundbelopp och lönebaserat utrymme', () => {
    // 2026: fyra inkomstbasbelopp för 2025 (80 600 kr) = 322 400 kr. Ingen lön ger inget lönebaserat utrymme.
    expect(limit(2026, { ownershipPct: 100, salariesPrevOre: 0, ownSalaryPrevOre: 0, savedOre: 0, interestSpaceOre: 0 })).toMatchObject({ baseOre: 32_240_000, wageOre: 0, totalOre: 32_240_000 });
    // 2027 med 800 000 kr i lön 2026: 50 % av (800 000 − 8 × 83 400) = 66 400 kr.
    expect(limit(2027, { ownershipPct: 100, salariesPrevOre: 80_000_000, ownSalaryPrevOre: 80_000_000, savedOre: 1_000_000, interestSpaceOre: 0 }))
      .toMatchObject({ baseOre: 33_360_000, wageOre: 6_640_000, savedOre: 1_000_000, totalOre: 41_000_000 });
    // Hälften av bolaget: halva grundbeloppet och halva löneunderlaget.
    expect(limit(2027, { ownershipPct: 50, salariesPrevOre: 200_000_000, ownSalaryPrevOre: 80_000_000, savedOre: 0, interestSpaceOre: 0 }))
      .toMatchObject({ baseOre: 16_680_000, wageOre: Math.round(0.5 * (100_000_000 - 66_720_000)) });
  });

  it('skatt på lön och utdelning', () => {
    expect(salaryTax(60_000_000, 32, 66_000_000)).toBe(19_200_000);
    expect(salaryTax(80_000_000, 32, 66_000_000)).toBe(25_600_000 + 2_800_000);
    // 400 000 kr inom gränsbeloppet till 20 %, 100 000 kr över som tjänst (32 %).
    expect(dividendTax(50_000_000, 40_000_000, 0, 32, 66_000_000, 8_340_000)).toBe(8_000_000 + 3_200_000);
  });

  it('ett år utan lön, och den bästa lönen', () => {
    const s = scenario(2026, 0, 100_000_000, inputs, { onlyLow: true });
    expect(s).toMatchObject({ corporateTaxOre: 20_600_000, limitOre: 33_360_000, dividendOre: 33_360_000, dividendTaxOre: 6_672_000, netOre: 26_688_000, leftInCompanyOre: 79_400_000 - 33_360_000 });
    expect(s.perKrona).toBe(0.64);
    // Utan behov: bara jämförelsen. Lön under brytpunkten ger ungefär 51 öre per krona.
    const plain = salaryPlan(2026, 100_000_000, inputs);
    expect(plain.recommended).toBeNull();
    expect(plain.points.find((p) => p.salaryOre === 66_000_000)!.perKrona).toBeLessThan(0.64);
    // Behöver 266 880 kr: utdelningen inom gränsbeloppet räcker, ingen lön.
    expect(salaryPlan(2026, 100_000_000, { ...inputs, needNetOre: 26_688_000 }).recommended!.salaryOre).toBe(0);
    // Behöver 500 000 kr: den lägsta lönen som räcker, och den kostar inte mer än vinsten.
    const need = salaryPlan(2026, 100_000_000, { ...inputs, needNetOre: 50_000_000 });
    expect(need.recommended!.netOre).toBeGreaterThanOrEqual(50_000_000);
    expect(salaryPlan(2026, 100_000_000, { ...inputs, needNetOre: 50_000_000 }).reachable).toBe(true);
    const below = scenario(2026, need.recommended!.salaryOre - 1_000_000, 100_000_000, inputs, { onlyLow: true });
    expect(below.netOre).toBeLessThan(50_000_000);
    expect(salaryPlan(2026, 10_000_000, { ...inputs, needNetOre: 50_000_000 }).reachable).toBe(false);
  });
});

describe('lön eller utdelning via API', () => {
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
    const y = new Date().getUTCFullYear();
    ledger.years = [{ id: String(y), from: `${y}-01-01`, to: `${y}-12-31` }];
    ledger.accountPlan = { [String(y)]: [{ number: 1930, name: 'Företagskonto', ibOre: 5_000_000, sru: null }, { number: 2081, name: 'Aktiekapital', ibOre: -5_000_000, sru: null }] };
    ledger.yearVoucherList = [{ externalId: 'A1', date: `${y}-01-15`, description: 'Försäljning', referenceType: 'MANUAL',
      rows: [{ account: 1930, debitOre: 50_000_000, creditOre: 0 }, { account: 3001, debitOre: 0, creditOre: 40_000_000 }, { account: 2611, debitOre: 0, creditOre: 10_000_000 }] }];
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

  it('räknar på bokföringen och sparar delägarens uppgifter', async () => {
    const r = (await app.inject({ method: 'GET', url: `${url}/owner`, headers: erik })).json();
    expect(r.year).toBeTruthy();
    expect(r.profit.ytdOre).toBe(40_000_000);
    const body = { ownershipPct: 100, savedOre: 2_000_000, interestSpaceOre: 0, municipalPct: 31.5, breakpointOre: 66_000_000, profitOre: 120_000_000, needNetOre: 40_000_000 };
    const s = (await app.inject({ method: 'PUT', url: `${url}/owner`, headers: erik, payload: body })).json();
    expect(s).toMatchObject({ inputs: body, updatedBy: 'Erik H.', profit: { ore: 120_000_000, manual: true } });
    expect((await app.inject({ method: 'PUT', url: `${url}/owner`, headers: erik, payload: { ...body, municipalPct: 70 } })).statusCode).toBe(400);
  });
});
