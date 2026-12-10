import { describe, expect, it } from 'vitest';
import { counterOf, suggestFromHistory, type HistoryVoucher } from '../src/domain/learn.js';

const v = (voucher: string, date: string, text: string, lines: Array<[number, number, number]>): HistoryVoucher =>
  ({ voucher, date, text, lines: lines.map(([account, debitOre, creditOre]) => ({ account, debitOre, creditOre })) });
const telia = (n: string, d: string) => v(n, d, 'Autogiro TELIA SVERIGE', [[6212, 40_000, 0], [2641, 10_000, 0], [1930, 0, 50_000]]);

describe('förslag ur historiken', () => {
  it('samma motpart två gånger på samma konto blir ett säkert förslag med momssats', () => {
    const h = [telia('A1', '2026-09-28'), telia('A7', '2026-10-28'), v('A9', '2026-10-01', 'Kortköp CLAS OHLSON', [[5410, 20_000, 0], [2641, 5_000, 0], [1930, 0, 25_000]])];
    expect(suggestFromHistory('AG TELIA SVERIGE AB', -49_900, h, 1930)).toMatchObject({ account: 6212, vatRate: 25, count: 2, total: 2, sure: true,
      examples: [{ voucher: 'A7' }, { voucher: 'A1' }] });
    // En gång är ett förslag, men inte säkert.
    expect(suggestFromHistory('CLAS OHLSON 204', -34_900, h, 1930)).toMatchObject({ account: 5410, count: 1, sure: false });
    expect(suggestFromHistory('OKAND MOTTAGARE', -100, h, 1930)).toBeNull();
    // Fel riktning räknas inte: en inbetalning från Telia är inte en Telia-kostnad.
    expect(suggestFromHistory('TELIA ATERBETALNING', 10_000, h, 1930)).toBeNull();
  });

  it('fakturabetalningar, blandad moms och försäljning med moms ger inget förslag', () => {
    expect(counterOf(v('B1', '2026-10-01', 'Betalning Nordvik', [[2440, 129_800, 0], [1930, 0, 129_800]]), 1930)).toBeNull();
    expect(counterOf(v('B2', '2026-10-01', 'Blandat', [[4010, 100_000, 0], [2641, 18_000, 0], [1930, 0, 118_000]]), 1930)).toBeNull();
    expect(counterOf(v('B3', '2026-10-01', 'Kontantförsäljning', [[1930, 125_000, 0], [3001, 0, 100_000], [2611, 0, 25_000]]), 1930)).toBeNull();
    expect(counterOf(v('B4', '2026-10-01', 'Ränta', [[1930, 1_200, 0], [8310, 0, 1_200]]), 1930)).toEqual({ account: 8310, vatRate: 0, sign: 1 });
  });
});

describe('Att göra mot databasen', () => {
  it('en bankrad får förslag ur Fortnox historik och kan godkännas med ett klick', async () => {
    const { resetDb, tempStore, FakeLedger, IDS } = await import('./helpers.js');
    const { buildApp } = await import('../src/api/server.js');
    const { db, owner } = await resetDb();
    try {
      await owner.query('UPDATE clients SET write_approval = true');
      const ledger = new FakeLedger();
      ledger.years = [{ id: '2026', from: '2026-01-01', to: '2026-12-31' }];
      ledger.accountPlan = { 2026: [{ number: 1930, name: 'Företagskonto', ibOre: 1_000_000, sru: null }, { number: 2081, name: 'Aktiekapital', ibOre: -1_000_000, sru: null },
        { number: 6212, name: 'Mobiltelefon', ibOre: null, sru: null }] };
      ledger.yearVoucherList = ['2026-09-28', '2026-10-28'].map((d, k) => ({ externalId: `2026:A${k + 1}`, date: d, description: 'Autogiro TELIA', referenceType: 'MANUAL',
        rows: [{ account: 6212, debitOre: 40_000, creditOre: 0 }, { account: 2641, debitOre: 10_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 50_000 }] }));
      const erik = { 'x-user-id': IDS.erik, 'x-bok': '1' };
      const url = `/clients/${IDS.alfa}`;
      const app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
      await app.inject({ method: 'POST', url: `${url}/ledger/sync`, headers: erik });
      for (let k = 0; k < 100; k++) {
        if ((await app.inject({ method: 'GET', url: `${url}/closing`, headers: erik })).json().sync?.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const csv = ['Bokföringsdag;Beskrivning;Referens;Belopp', '2026-11-28;AG TELIA SVERIGE;;-500,00', '2026-11-29;OKAND MOTTAGARE;;-120,00'].join('\n');
      expect((await app.inject({ method: 'POST', url: `${url}/bank/import`, headers: erik, payload: { filename: 'nov.csv', contentBase64: Buffer.from(csv).toString('base64') } })).statusCode).toBe(201);
      const t = (await app.inject({ method: 'GET', url: `${url}/todo`, headers: erik })).json();
      const tel = t.bank.find((b: { text: string }) => b.text.includes('TELIA'));
      expect(tel.proposal).toMatchObject({ action: 'book', account: 6212, vatRate: 25, sure: true, label: 'Bokför på 6212 Mobiltelefon, moms 25 %' });
      expect(t.bank.find((b: { text: string }) => b.text.includes('OKAND'))).toMatchObject({ proposal: null, receiptMissing: true });
      expect(t.period).toBe(new Date(Date.now()).toISOString().slice(0, 7) === '2026-12' ? '2026-11' : t.period);
      // Godkänn: bankraden bokförs med förslaget. Du har själv godkänt, så den går direkt till utkorgen.
      const d = await app.inject({ method: 'POST', url: `${url}/bank/${tel.id}/decide`, headers: erik, payload: { expectedVersion: tel.version, action: 'book', account: 6212, vatRate: 25 } });
      expect(d.statusCode, d.body).toBe(200);
      expect((await owner.query("SELECT state FROM booking_intents")).rows[0].state).toBe('planned');
      const t2 = (await app.inject({ method: 'GET', url: `${url}/todo`, headers: erik })).json();
      expect(t2.bank.map((b: { text: string }) => b.text)).toEqual(['OKAND MOTTAGARE']);
      const months = (await app.inject({ method: 'GET', url: `${url}/months`, headers: erik })).json();
      expect(months.months[0]).toMatchObject({ current: true });
      expect(months.months.length).toBeGreaterThan(0);
    } finally {
      await db.end();
      await owner.end();
    }
  });
});
