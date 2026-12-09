import { describe, expect, it } from 'vitest';
import { compareFacit, parseBalanceText, parseSie } from '../src/domain/openingfacit.js';

describe('balansräkningen som facit', () => {
  it('läser SIE 4: UB för år 0, kontonamn och bokslutsdatum', () => {
    const p = parseSie(['#FLAGGA 0', '#SIETYP 4', '#RAR 0 20250101 20251231', '#RAR -1 20240101 20241231', '#KONTO 1930 "Företagskonto"', '#KONTO 2081 "Aktiekapital"',
      '#UB 0 1930 52100.50', '#UB -1 1930 999.00', '#UB 0 2081 -25000.00', '#UB 0 2099 -27100.50', '#UB 0 3001 -1.00', '#RES 0 3001 -100000.00'].join('\r\n'))!;
    expect(p.date).toBe('2025-12-31');
    expect(p.accounts).toEqual([{ account: 1930, name: 'Företagskonto', ore: 5_210_050 }, { account: 2081, name: 'Aktiekapital', ore: -2_500_000 }, { account: 2099, name: '', ore: -2_710_050 }]);
    expect(p.sumOre).toBe(0);
    expect(parseSie('1930 Bank 100,00')).toBeNull();
  });

  it('läser Fortnox balansrapport (sista beloppet är utgående balans) med debet positivt', () => {
    const p = parseBalanceText(['Balansrapport Ian Strauss AB', 'Konto Benämning Ing balans Ing saldo Period Utg balans',
      '1355 Andelar i intresseföretag 150 000,00 150 000,00 0,00 150 000,00', '1930 Företagskonto 12 345,67 12 345,67 -2 345,67 10 000,00',
      '2081 Aktiekapital -25 000,00 -25 000,00 0,00 -25 000,00', '2099 Årets resultat 0,00 0,00 -135 000,00 -135 000,00', 'SUMMA TILLGÅNGAR 160 000,00']);
    expect(p.convention).toBe('signed');
    expect(p.accounts.map((a) => [a.account, a.name, a.ore])).toEqual([[1355, 'Andelar i intresseföretag', 15_000_000], [1930, 'Företagskonto', 1_000_000], [2081, 'Aktiekapital', -2_500_000], [2099, 'Årets resultat', -13_500_000]]);
    expect(p.sumOre).toBe(0);
  });

  it('en uppställd balansräkning med skulder som positiva tal vänds, och hela kronor går bra', () => {
    const p = parseBalanceText(['1930 Företagskonto 52 100', '1510 Kundfordringar 10 000', '2081 Aktiekapital 25 000', '2440 Leverantörsskulder 37 100', '1938 Faktura- och betaltjänster (2 000)', '2099 Årets resultat (2 000)']);
    expect(p.convention).toBe('flipped');
    expect(Object.fromEntries(p.accounts.map((a) => [a.account, a.ore]))).toEqual({ 1510: 1_000_000, 1930: 5_210_000, 1938: -200_000, 2081: -2_500_000, 2099: 200_000, 2440: -3_710_000 });
    expect(p.sumOre).toBe(0);
  });

  it('skiljer på fel i årets bokföring och fel i nästa års ingående balans', () => {
    const facit = [{ account: 1355, name: 'Andelar', ore: 15_000_000 }, { account: 1930, name: 'Bank', ore: 1_000_000 }, { account: 2099, name: 'Resultat', ore: -16_000_000 }];
    const closing = new Map([[1355, 15_000_000], [1930, 1_000_000], [2099, -15_000_000], [2440, -1_000_000]]);
    const opening = new Map([[1355, 0], [1930, 1_000_000], [2099, -16_000_000]]);
    const r = compareFacit(facit, closing, opening, new Map([[2440, 'Leverantörsskulder']]));
    expect(Object.fromEntries(r.rows.map((x) => [x.account, x.status]))).toEqual({ 1355: 'opening', 1930: 'ok', 2099: 'books', 2440: 'books' });
    expect(r.rows.find((x) => x.account === 2440)!.name).toBe('Leverantörsskulder');
    expect(r).toMatchObject({ booksDiff: 2, openingDiff: 1, booksDiffOre: 2_000_000, openingDiffOre: 15_000_000 });
  });
});

describe('Kom igång mot databasen', () => {
  it('jämför uppladdad balansräkning med Fortnox och visar nästa steg', async () => {
    const { resetDb, tempStore, FakeLedger, IDS } = await import('./helpers.js');
    const { buildApp } = await import('../src/api/server.js');
    const { db, owner } = await resetDb();
    try {
      const ledger = new FakeLedger();
      ledger.years = [{ id: '2025', from: '2025-01-01', to: '2025-12-31' }, { id: '2026', from: '2026-01-01', to: '2026-12-31' }];
      ledger.accountPlan = {
        2025: [{ number: 1930, name: 'Företagskonto', ibOre: 2_500_000, sru: null }, { number: 2081, name: 'Aktiekapital', ibOre: -2_500_000, sru: null }, { number: 1355, name: 'Andelar', ibOre: 0, sru: null }],
        2026: [{ number: 1930, name: 'Företagskonto', ibOre: 1_000_000, sru: null }, { number: 2081, name: 'Aktiekapital', ibOre: -2_500_000, sru: null }, { number: 1355, name: 'Andelar', ibOre: 0, sru: null }, { number: 2099, name: 'Årets resultat', ibOre: 1_500_000, sru: null }],
      };
      ledger.yearVoucherList = [{ externalId: '2025:A1', date: '2025-06-01', description: 'Köp av andelar', referenceType: 'MANUAL',
        rows: [{ account: 1355, debitOre: 1_500_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 1_500_000 }] }];
      const erik = { 'x-user-id': IDS.erik, 'x-bok': '1' };
      const url = `/clients/${IDS.alfa}`;
      const app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
      await app.inject({ method: 'POST', url: `${url}/ledger/sync`, headers: erik });
      for (let k = 0; k < 100; k++) {
        if ((await app.inject({ method: 'GET', url: `${url}/closing`, headers: erik })).json().sync?.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const before = (await app.inject({ method: 'GET', url: `${url}/onboarding`, headers: erik })).json();
      expect(before.prevEnd).toBe('2025-12-31');
      expect(before.steps.find((s: { key: string }) => s.key === 'facit')).toMatchObject({ status: 'todo' });

      const sie = ['#SIETYP 4', '#RAR 0 20250101 20251231', '#KONTO 1355 "Andelar"', '#UB 0 1355 15000.00', '#UB 0 1930 10000.00', '#UB 0 2081 -25000.00'].join('\n');
      const pv = await app.inject({ method: 'POST', url: `${url}/opening-facit/preview`, headers: erik, payload: { filename: 'bokslut.se', contentBase64: Buffer.from(sie).toString('base64'), asOf: '2025-12-31' } });
      expect(pv.statusCode, pv.body).toBe(200);
      const p = pv.json();
      // 2025 stämmer i Fortnox; de ingående balanserna 2026 har andelarna på 0 och resultatet på 2099.
      expect(p.comparison).toMatchObject({ yearInCopy: true, booksDiff: 0, openingDiff: 2 });
      // Inget sparat än.
      expect((await owner.query('SELECT count(*)::int AS n FROM opening_facits')).rows[0].n).toBe(0);
      const sv = await app.inject({ method: 'POST', url: `${url}/opening-facit`, headers: erik, payload: { asOf: p.parsed.date, filename: 'bokslut.se', source: p.parsed.source, accounts: p.parsed.accounts } });
      expect(sv.statusCode, sv.body).toBe(200);
      const after = (await app.inject({ method: 'GET', url: `${url}/onboarding`, headers: erik })).json();
      expect(after.steps.find((s: { key: string }) => s.key === 'facit')).toMatchObject({ status: 'done' });
      expect(after.steps.find((s: { key: string }) => s.key === 'opening')).toMatchObject({ status: 'problem', title: expect.stringMatching(/2 konton/) });
      expect(after.facit.rows.find((r: { account: number }) => r.account === 1355)).toMatchObject({ facitOre: 1_500_000, closingOre: 1_500_000, openingOre: 0, status: 'opening' });
      expect((await app.inject({ method: 'POST', url: `${url}/opening-facit/preview`, headers: erik, payload: { filename: 'x.txt', contentBase64: Buffer.from('hej').toString('base64'), asOf: '2025-12-31' } })).statusCode).toBe(422);
    } finally {
      await db.end();
      await owner.end();
    }
  });
});
