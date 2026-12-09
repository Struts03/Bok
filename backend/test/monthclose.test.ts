import { describe, expect, it } from 'vitest';
import type { AccountInfo, LedgerEntry } from '../src/domain/closing.js';
import { monthCloseReview, type MonthCloseInput } from '../src/domain/monthclose.js';

const acc = (o: Record<number, number>, names: Record<number, string> = {}): AccountInfo[] =>
  Object.entries(o).map(([n, ib]) => ({ number: Number(n), name: names[Number(n)] ?? `Konto ${n}`, ibOre: ib }));
const row = (voucher: string, date: string, account: number, amount: number): LedgerEntry =>
  ({ voucher, date, account, debitOre: amount > 0 ? amount : 0, creditOre: amount < 0 ? -amount : 0 });

/** Pilotbolagets kända avvikelser, i liten skala. */
function pilot(): MonthCloseInput {
  // 2025: 1355 får 150 000 kr, 1930 betalar. Momsen 2611 redovisas aldrig. Resultatet bokförs på 2099.
  const prevRows = [
    row('A1', '2025-03-10', 1355, 15_000_000), row('A1', '2025-03-10', 1930, -15_000_000),
    row('A2', '2025-06-01', 1930, 12_500_000), row('A2', '2025-06-01', 3001, -10_000_000), row('A2', '2025-06-01', 2611, -2_500_000),
    row('A3', '2025-12-31', 8999, 10_000_000), row('A3', '2025-12-31', 2099, -10_000_000),
  ];
  const prevAcc = acc({ 1355: 0, 1930: 20_000_000, 2081: -20_000_000, 2611: 0, 2099: 0, 3001: 0, 8999: 0 });
  // 2026: ingående balanser hämtades före bokföringen 2025: 1355 har 0 och 1930 har 200 000.
  // Det som skiljer läggs på 2091 för att de ingående balanserna ändå ska gå jämnt ut.
  const accounts = acc({ 1355: 0, 1930: 20_000_000, 1938: 0, 2081: -20_000_000, 2091: 0, 2611: -2_500_000, 2099: 0 },
    { 1355: 'Indoor Golf', 1930: 'Företagskonto', 1938: 'Faktura- och betaltjänster', 2611: 'Utgående moms 25 %' });
  accounts.find((a) => a.number === 2091)!.ibOre = 2_500_000;
  const rows = [
    row('B1', '2026-11-05', 1938, -2_998_800), row('B1', '2026-11-05', 1930, 2_998_800),
    row('B2', '2026-11-20', 6570, 10_000), row('B2', '2026-11-20', 1930, -10_000),
  ];
  return {
    period: '2026-11', today: '2026-12-09',
    year: { from: '2026-01-01', to: '2026-12-31', accounts, rows, voucherText: new Map([['B1', 'Utbetalning betaltjänst'], ['B2', 'Bankavgift']]) },
    prev: { from: '2025-01-01', to: '2025-12-31', accounts: prevAcc, rows: prevRows, voucherText: new Map([['A1', 'Köp golfsimulator']]) },
    lastSync: '2026-12-08T10:00:00.000Z', lastBokWrite: null, bankAccount: 1930,
    bank: {
      balance: { date: '2026-11-30', ore: 20_000_000 + 2_998_800 - 10_000 },
      coveredThrough: '2026-11-30',
      rows: [],
    },
    invoices: [], documents: [], intents: [],
  };
}

const keys = (r: ReturnType<typeof monthCloseReview>, level?: string) => r.findings.filter((f) => !level || f.level === level).map((f) => f.key);

describe('stängning av en månad', () => {
  it('visar pilotbolagets kända avvikelser med konto, belopp och underlag', () => {
    const r = monthCloseReview(pilot());
    expect(r.ready).toBe(false);
    // Ingående balans: 1355 är inte avstämningskonto och kan förklaras, 1930 måste rättas.
    const golf = r.findings.find((f) => f.key === 'I:1355')!;
    expect(golf).toMatchObject({ level: 'explain', account: 1355, amountOre: -15_000_000 });
    expect(golf.evidence.some((e) => e.kind === 'voucher' && e.ref === 'A1' && e.text === 'Köp golfsimulator')).toBe(true);
    expect(r.findings.find((f) => f.key === 'I:1930')).toMatchObject({ level: 'block', check: 'I1', amountOre: 2_500_000 });
    expect(r.findings.find((f) => f.key === 'I:2099')).toMatchObject({ level: 'explain', check: 'I2' });
    expect(keys(r)).not.toContain('I:2611');
    // Gammal moms från ingående balans.
    expect(r.findings.find((f) => f.key === 'M1')).toMatchObject({ level: 'explain', amountOre: -2_500_000 });
    // 1938 under noll, med löpande saldo i underlaget.
    const neg = r.findings.find((f) => f.key === 'T1:1938')!;
    expect(neg).toMatchObject({ level: 'explain', amountOre: -2_998_800 });
    expect(neg.evidence.at(-1)).toMatchObject({ ref: 'B1', balanceOre: -2_998_800 });
    // Banken stämmer.
    expect(r.findings.find((f) => f.key === 'B1')).toMatchObject({ level: 'ok' });
  });

  it('obokade bankrader, underlag och osäkra skrivningar stoppar månaden', () => {
    const i = pilot();
    i.bank.rows = [
      { id: 'x1', date: '2026-11-12', amountOre: -50_000, text: 'TELIA', status: 'awaiting_review', card: false },
      { id: 'x2', date: '2026-11-14', amountOre: -20_000, text: 'ICA', status: 'awaiting_customer', card: false },
      { id: 'x3', date: '2026-11-15', amountOre: -125_000, text: 'BG 5050', status: 'planned', card: false },
      { id: 'x4', date: '2026-10-31', amountOre: -1, text: 'OKTOBER', status: 'unmatched', card: false },
    ];
    i.bank.balance!.ore -= 50_000 + 20_000 + 125_000;
    i.invoices = [{ id: 'f1', date: '2026-11-03', text: 'Underlaget Telia 123', amountOre: 50_000, status: 'awaiting_review' }];
    i.intents = [{ id: 'w1', date: '2026-11-15', kind: 'supplier_payment', state: 'unknown', text: 'Betalning BG 5050', amountOre: -125_000, bankTransactionId: 'x3', error: 'Timeout' }];
    const r = monthCloseReview(i);
    expect(keys(r, 'block')).toEqual(expect.arrayContaining(['B2:x1', 'U1:f1', 'W1:w1']));
    expect(keys(r)).not.toContain('B2:x4');
    expect(r.findings.find((f) => f.key === 'B3:x2')).toMatchObject({ level: 'explain' });
    expect(r.findings.find((f) => f.key === 'W1:w1')!.title).toMatch(/Osäkert om/);
    // Skillnaden mot 1930 förklaras helt av raderna ovan.
    expect(r.findings.find((f) => f.key === 'B1')).toMatchObject({ level: 'info', amountOre: -195_000 });
  });

  it('en skillnad mot banken som inte förklaras stoppar alltid, med hela beloppet', () => {
    // Täckning: för varje skillnad måste blockerande utfall förklara hela beloppet.
    for (const [extraLine, hidden] of [[0, 30_000], [-40_000, 7_500], [-40_000, -12_345]] as const) {
      const i = pilot();
      if (extraLine) i.bank.rows = [{ id: 'y', date: '2026-11-18', amountOre: extraLine, text: 'OKÄND', status: 'unmatched', card: false }];
      i.bank.balance!.ore += extraLine + hidden;
      const r = monthCloseReview(i);
      const bankBlocks = r.findings.filter((f) => f.level === 'block' && (f.check === 'B1' || f.check === 'B2' || (f.check === 'W1')));
      const explained = bankBlocks.reduce((s, f) => s + (f.amountOre ?? 0), 0);
      expect(explained, `skillnad ${extraLine + hidden} öre`).toBe(extraLine + hidden);
      expect(r.findings.find((f) => f.key === 'B1')!.level).toBe('block');
    }
  });

  it('data som saknas ger aldrig ok', () => {
    let i = pilot();
    i.year = null;
    let r = monthCloseReview(i);
    expect(r.findings.find((f) => f.key === 'D1')).toMatchObject({ level: 'block' });
    expect(r.ready).toBe(false);

    i = pilot();
    i.lastSync = '2026-11-29T10:00:00.000Z';
    expect(monthCloseReview(i).findings.find((f) => f.key === 'D1')).toMatchObject({ level: 'block', title: 'Bokföringen är hämtad före månadens slut' });

    i = pilot();
    i.lastBokWrite = '2026-12-08T11:00:00.000Z';
    expect(monthCloseReview(i).findings.find((f) => f.key === 'D1')!.level).toBe('block');

    i = pilot();
    i.bank.balance = null;
    expect(monthCloseReview(i).findings.find((f) => f.key === 'B1')).toMatchObject({ level: 'block', title: 'Bankens saldo den 2026-11-30 är okänt' });

    i = pilot();
    i.bank.coveredThrough = '2026-11-25';
    r = monthCloseReview(i);
    expect(r.findings.find((f) => f.key === 'B1')!.level).toBe('block');
    expect(r.findings.find((f) => f.key === 'B1')!.detail).toMatch(/2026-11-25/);

    i = pilot();
    i.prev = null;
    expect(monthCloseReview(i).findings.find((f) => f.key === 'I')).toMatchObject({ level: 'info' });
  });

  it('en ren månad är redo för stängning', () => {
    const i = pilot();
    i.prev = null;
    i.year!.accounts = acc({ 1930: 20_000_000, 2081: -20_000_000 });
    i.year!.rows = [row('B2', '2026-11-20', 6570, 10_000), row('B2', '2026-11-20', 1930, -10_000)];
    i.bank.balance!.ore = 20_000_000 - 10_000;
    const r = monthCloseReview(i);
    expect(keys(r, 'block')).toEqual([]);
    expect(keys(r, 'explain')).toEqual([]);
    expect(r.ready).toBe(true);
  });
});

describe('stängningen mot databasen', () => {
  it('läser kopian, kontoutdraget och Boks underlag för månaden', async () => {
    const { resetDb, tempStore, FakeLedger, IDS } = await import('./helpers.js');
    const { buildApp } = await import('../src/api/server.js');
    const { db, owner } = await resetDb();
    try {
      const ledger = new FakeLedger();
      ledger.years = [{ id: '2026', from: '2026-01-01', to: '2026-12-31' }];
      ledger.accountPlan = { 2026: [{ number: 1930, name: 'Företagskonto', ibOre: 5_000_000, sru: null }, { number: 2081, name: 'Aktiekapital', ibOre: -5_000_000, sru: null },
        { number: 1938, name: 'Betaltjänster', ibOre: 0, sru: null }] };
      ledger.yearVoucherList = [{ externalId: '2026:A1', date: '2026-11-05', description: 'Utbetalning betaltjänst', referenceType: 'MANUAL',
        rows: [{ account: 1930, debitOre: 2_998_800, creditOre: 0 }, { account: 1938, debitOre: 0, creditOre: 2_998_800 }] }];
      const erik = { 'x-user-id': IDS.erik };
      const url = `/clients/${IDS.alfa}`;
      const app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
      await app.inject({ method: 'POST', url: `${url}/ledger/sync`, headers: erik });
      for (let k = 0; k < 100; k++) {
        if ((await app.inject({ method: 'GET', url: `${url}/closing`, headers: erik })).json().sync?.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      // Kontoutdrag för slutet av november med en okänd utbetalning. (Rader som redan är bokförda i Fortnox
      // känns inte igen förrän bankraderna jämförs med huvudboken, steg 2.)
      const csv = ['Bokföringsdag;Beskrivning;Referens;Belopp;Bokfört saldo', '2026-11-28;OKAND MOTTAGARE;;-1 500,00;78 488,00'].join('\n');
      const imp = await app.inject({ method: 'POST', url: `${url}/bank/import`, headers: erik, payload: { filename: 'nov.csv', contentBase64: Buffer.from(csv).toString('base64') } });
      expect(imp.statusCode, imp.body).toBe(201);
      const r = (await app.inject({ method: 'GET', url: `${url}/close/2026-11`, headers: erik })).json();
      const find = (k: string) => r.findings.find((f: { key: string }) => f.key === k || f.key.startsWith(k));
      expect(r.label).toBe('november 2026');
      expect(r.ready).toBe(false);
      expect(find('T1:1938')).toMatchObject({ level: 'explain', amountOre: -2_998_800 });
      // Utbetalningen utan underlag blir en fråga om kvitto till kunden, och kan förklaras.
      expect(find('B3:')).toMatchObject({ level: 'explain', amountOre: -150_000 });
      expect(find('B1')).toMatchObject({ level: 'info', amountOre: -150_000 });
      expect((await app.inject({ method: 'GET', url: `${url}/close/2026-13`, headers: erik })).statusCode).toBe(400);
      const sum = (await app.inject({ method: 'GET', url: '/close-summary', headers: erik })).json();
      expect(sum.clients.find((c: { clientId: string }) => c.clientId === IDS.alfa)).toBeTruthy();
    } finally {
      await db.end();
      await owner.end();
    }
  });
});
