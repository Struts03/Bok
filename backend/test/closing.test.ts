import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { balances, closingReview, result, type LedgerEntry } from '../src/domain/closing.js';
import type { HistoryVoucher } from '../src/domain/history.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

const accounts = [
  { number: 1510, name: 'Kundfordringar', ibOre: 0 },
  { number: 1930, name: 'Företagskonto', ibOre: 5_000_000 },
  { number: 2081, name: 'Aktiekapital', ibOre: -2_500_000 },
  { number: 2091, name: 'Balanserad vinst', ibOre: -2_500_000 },
  { number: 3001, name: 'Försäljning 25 %', ibOre: null },
];

/** Kvartal 1 redovisat, kvartal 2 inte. */
const vouchers: HistoryVoucher[] = [
  { externalId: '2026:B1', date: '2026-02-10', description: 'Kundfaktura 1', referenceType: 'INVOICE',
    rows: [{ account: 1510, debitOre: 1_250_000, creditOre: 0 }, { account: 3001, debitOre: 0, creditOre: 1_000_000 }, { account: 2611, debitOre: 0, creditOre: 250_000 }] },
  { externalId: '2026:C1', date: '2026-03-05', description: 'Inbetalning', referenceType: 'INVOICEPAYMENT',
    rows: [{ account: 1930, debitOre: 1_250_000, creditOre: 0 }, { account: 1510, debitOre: 0, creditOre: 1_250_000 }] },
  { externalId: '2026:A1', date: '2026-03-31', description: 'Momsredovisning', referenceType: 'MANUAL',
    rows: [{ account: 2611, debitOre: 250_000, creditOre: 0 }, { account: 2650, debitOre: 0, creditOre: 250_000 }] },
  { externalId: '2026:A2', date: '2026-05-10', description: 'IT-tjänst', referenceType: 'MANUAL',
    rows: [{ account: 6540, debitOre: 400_000, creditOre: 0 }, { account: 2641, debitOre: 100_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 500_000 }] },
];
const entries = (vs: HistoryVoucher[]): LedgerEntry[] => vs.flatMap((v) => v.rows.map((r) => ({ voucher: v.externalId, date: v.date, ...r })));
const input = { year: { from: '2026-01-01', to: '2026-12-31' }, accounts, rows: entries(vouchers), today: '2026-12-08', vatKind: 'quarter' as const, bankAccount: 1930 };

describe('avstämning', () => {
  it('saldon börjar på ingående balans och resultatet ger bolagsskatt', () => {
    const b = balances(accounts, input.rows, '2026-12-08');
    expect(b.get(1930)).toBe(5_000_000 + 1_250_000 - 500_000);
    expect(b.get(2650)).toBe(-250_000);
    expect(result(input.rows, '2026-01-01', '2026-12-08')).toEqual({ revenueOre: 1_000_000, resultBeforeTaxOre: 600_000, estimatedTaxOre: 123_600 });
  });

  it('hittar omoms som inte redovisats, och flaggar den bara en gång', () => {
    const r = closingReview(input);
    const titles = r.checks.map((c) => `${c.level} ${c.title}`);
    expect(titles).toContain('ok Momsen för kvartal 1 2026 (jan–mar) är redovisad');
    expect(titles).toContain('fail Momsen för kvartal 2 2026 (apr–jun) är inte redovisad i bokföringen');
    expect(titles.filter((t) => t.includes('kvartal 3'))).toEqual([]);
    expect(titles).toContain('ok Alla 4 verifikationer går jämnt ut');
    expect(titles).toContain('ok Ingående balanser går jämnt ut');
    expect(r.checks[0]!.level).toBe('fail');
    expect(r.kpis).toMatchObject({ bankOre: 5_750_000, vatOre: -250_000 + 100_000, receivablesOre: 0 });
    expect(r.balanceSheet.map((x) => x.number)).toEqual([1930, 2081, 2091, 2641, 2650]);
  });

  it('ojämna verifikationer, oavslutat år och kundfordringar som inte stämmer', () => {
    const bad = [...input.rows, { voucher: '2026:A9', date: '2026-06-01', account: 1930, debitOre: 100, creditOre: 0 }];
    const r = closingReview({ ...input, rows: bad, accounts: accounts.map((a) => (a.number === 2091 ? { ...a, ibOre: -2_000_000 } : a)), receivablesOre: 300_000 });
    const byTitle = Object.fromEntries(r.checks.map((c) => [c.title, c]));
    expect(byTitle['1 verifikationer går inte jämnt ut']?.detail).toBe('2026:A9');
    expect(byTitle['Föregående år ser inte avslutat ut']?.level).toBe('fail');
    expect(byTitle['Kundfordringarna stämmer inte med kundreskontran']?.level).toBe('warn');
  });

  it('förklarar ingående balanser som inte stämmer med förra årets utgående', () => {
    // 2025: IB 1930 50 000, försäljning 20 000 kr ex moms. Resultatet 20 000 kr har inte förts till 2099.
    const prevAccounts = [{ number: 1930, name: 'Företagskonto', ibOre: 5_000_000 }, { number: 2081, name: 'Aktiekapital', ibOre: -2_500_000 }, { number: 2091, name: 'Balanserad vinst', ibOre: -2_500_000 }];
    const prevRows: LedgerEntry[] = [{ voucher: '2025:A1', date: '2025-05-01', account: 1930, debitOre: 2_500_000, creditOre: 0 },
      { voucher: '2025:A1', date: '2025-05-01', account: 3001, debitOre: 0, creditOre: 2_000_000 }, { voucher: '2025:A1', date: '2025-05-01', account: 2611, debitOre: 0, creditOre: 500_000 }];
    const prev = { from: '2025-01-01', to: '2025-12-31', accounts: prevAccounts, rows: prevRows };
    const ib = (o: Record<number, number>) => [1930, 2081, 2091, 2611].map((n) => ({ number: n, name: String(n), ibOre: o[n] ?? 0 }));
    // Bara resultatet saknas.
    let r = closingReview({ ...input, rows: [], accounts: ib({ 1930: 7_500_000, 2081: -2_500_000, 2091: -2_500_000, 2611: -500_000 }), prev });
    expect(r.checks.find((c) => c.level === 'fail')).toMatchObject({ title: 'Resultatet för 2025 är inte överfört till eget kapital' });
    // Ingående moms på 2611 hämtades före momsredovisningen: kontot skiljer.
    r = closingReview({ ...input, rows: [], accounts: ib({ 1930: 7_500_000, 2081: -2_500_000, 2091: -2_500_000, 2611: 0 }), prev });
    const f = r.checks.find((c) => c.title.startsWith('De ingående balanserna stämmer inte'))!;
    expect(f.detail).toMatch(/^1 konto skiljer\. 2611 2611: utgående 2025 −5\s000 kr, ingående nu 0 kr/);
    // 2025 års resultat är inte heller bokfört på 2099: först bokslutet, sedan de ingående balanserna.
    expect(f.detail).toMatch(/resultatet för 2025 \(20\s000 kr\) inte är bokfört på 2099/);
    expect(r.kpis.openingGapOre).toBe(2_500_000);
    // Med resultatet bokfört på 2099 i 2025 räcker det att uppdatera de ingående balanserna.
    const booked = { ...prev, accounts: [...prevAccounts, { number: 2099, name: 'Årets resultat', ibOre: 0 }], rows: [...prevRows,
      { voucher: '2025:B1', date: '2025-12-31', account: 8999, debitOre: 2_000_000, creditOre: 0 }, { voucher: '2025:B1', date: '2025-12-31', account: 2099, debitOre: 0, creditOre: 2_000_000 }] };
    r = closingReview({ ...input, rows: [], accounts: ib({ 1930: 7_500_000, 2081: -2_500_000, 2091: -2_500_000, 2611: 0 }), prev: booked });
    const g = r.checks.find((c) => c.title.startsWith('De ingående balanserna stämmer inte'))!;
    expect(g.detail).toMatch(/går jämnt ut, så det räcker att uppdatera de ingående balanserna/);
    expect(g.detail).toMatch(/2099 Årets resultat: utgående 2025 −20\s000 kr, ingående nu 0 kr/);
  });

  it('momsen: ingående balans och momsperiod', () => {
    const acc = [...accounts, { number: 2611, name: 'Utgående moms', ibOre: -300_000 }, { number: 2081, name: 'Aktiekapital', ibOre: -2_200_000 }].filter((a, k, all) => all.findIndex((b) => b.number === a.number) === k);
    const rows = entries(vouchers).filter((x) => x.voucher !== '2026:A1');
    const r = closingReview({ ...input, accounts: acc, rows });
    const v = r.checks.find((c) => c.title.startsWith('Momsen för kvartal 1'))!;
    expect(v.detail).toMatch(/3\s000 kr ingående balans/);
    expect(v.detail).toMatch(/Ingen moms har förts till 2650 i år/);
  });

  it('leverantörsskulderna mot leverantörsreskontran', () => {
    const withAp = [...input.rows,
      { voucher: '2026:L1', date: '2026-06-01', account: 5410, debitOre: 400_000, creditOre: 0 },
      { voucher: '2026:L1', date: '2026-06-01', account: 2440, debitOre: 0, creditOre: 400_000 }];
    const title = (p: number) => closingReview({ ...input, rows: withAp, payablesOre: p }).checks.find((c) => c.title.startsWith('Leverantörsskulderna'));
    expect(title(400_000)?.level).toBe('ok');
    expect(title(150_000)).toMatchObject({ level: 'warn', title: 'Leverantörsskulderna stämmer inte med leverantörsreskontran' });
    expect(title(150_000)?.detail).toMatch(/2440 visar 4\s000 kr/);
    expect(closingReview({ ...input, rows: withAp }).checks.some((c) => c.title.startsWith('Leverantörsskulderna'))).toBe(false);
  });

  it('negativ bank och saknade ingående balanser', () => {
    const r = closingReview({ ...input, accounts: accounts.map((a) => ({ ...a, ibOre: null })) });
    expect(r.checks.map((c) => c.title)).toEqual(expect.arrayContaining(['Ingående balanser saknas']));
    const neg = closingReview({ ...input, rows: entries(vouchers.slice(3)), accounts: accounts.map((a) => ({ ...a, ibOre: null })) });
    expect(neg.checks.some((c) => c.title === 'Bankkontot 1930 är negativt i bokföringen')).toBe(true);
  });
});

describe('kopian av huvudboken via API', () => {
  let db: Db;
  let owner: pg.Client;
  let ledger: FakeLedger;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    ledger = new FakeLedger();
    ledger.years = [{ id: '2026', from: '2026-01-01', to: '2026-12-31' }, { id: '2027', from: '2027-01-01', to: '2027-12-31' }];
    ledger.accountPlan = { '2026': accounts.map((a) => ({ ...a, sru: null })) };
    ledger.yearVoucherList = vouchers;
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  const waitDone = async () => {
    for (let i = 0; i < 100; i++) {
      const c = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/closing`, headers: erik })).json();
      if (c.sync?.status !== 'running') return c;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Hämtningen blev aldrig klar');
  };

  it('hämtar bokföringen, stämmer av och hämtar bara nytt nästa gång', async () => {
    const empty = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/closing`, headers: erik })).json();
    expect(empty).toMatchObject({ sync: null, year: null, review: null });

    const s = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/ledger/sync`, headers: erik });
    expect(s.statusCode).toBe(202);
    const c = await waitDone();
    expect(c.sync).toMatchObject({ status: 'done', new_vouchers: 4 });
    expect(c.year).toMatchObject({ year_id: '2026', vouchers: 4 });
    // Momsen för kvartal 2 är inte redovisad. Kundreskontran går inte att läsa här, så den kontrollen hoppas över.
    expect(c.review.checks.some((x: { title: string }) => x.title.startsWith('Momsen för kvartal 2'))).toBe(true);
    expect(c.review.kpis.resultBeforeTaxOre).toBe(600_000);

    // Nästa hämtning tar bara nya verifikationer.
    ledger.yearVoucherList = [...vouchers, { externalId: '2026:A3', date: '2026-06-30', description: 'Momsredovisning', referenceType: 'MANUAL',
      rows: [{ account: 2641, debitOre: 0, creditOre: 100_000 }, { account: 2650, debitOre: 100_000, creditOre: 0 }] }];
    await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/ledger/sync`, headers: erik });
    const c2 = await waitDone();
    expect(c2.sync.new_vouchers).toBe(1);
    expect(c2.review.checks.filter((x: { level: string }) => x.level === 'fail')).toEqual([]);
    expect((await owner.query('SELECT count(*)::int AS n FROM ledger_rows')).rows[0].n).toBe(12);

    // Bolagen ser inte varandras huvudbok.
    const beta = (await app.inject({ method: 'GET', url: `/clients/${IDS.beta}/closing`, headers: erik })).json();
    expect(beta.year ?? null).toBeNull();
  });
});
