import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { classify, entryLines, matchEntries, monthlyDue, parseTaxAccount } from '../src/domain/taxaccount.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

describe('skattekontot', () => {
  it('läser rader med tab och med mellanslag', () => {
    const tabs = 'Datum\tTransaktion\tBelopp\tSaldo\n2026-11-12\tMoms okt 2026\t−12 345\t5 432\n2026-11-13\tInbetalning\t15 000\t20 432';
    expect(parseTaxAccount(tabs)).toEqual({
      entries: [
        { date: '2026-11-12', text: 'Moms okt 2026', amountOre: -1_234_500, balanceOre: 543_200 },
        { date: '2026-11-13', text: 'Inbetalning', amountOre: 1_500_000, balanceOre: 2_043_200 },
      ],
      skipped: ['Datum\tTransaktion\tBelopp\tSaldo'],
    });
    const spaces = parseTaxAccount('261112 Moms okt 2026 -12 345 5 432\n20261201 Intäktsränta 3,50\n2026-12-05 Kostnadsränta -23 kr');
    expect(spaces.entries.map((e) => [e.date, e.text, e.amountOre, e.balanceOre])).toEqual([
      ['2026-11-12', 'Moms okt 2026', -1_234_500, 543_200],
      ['2026-12-01', 'Intäktsränta', 350, null],
      ['2026-12-05', 'Kostnadsränta', -2_300, null],
    ]);
  });

  it('konterar och matchar', () => {
    expect(classify('Intäktsränta', 1930)?.account).toBe(8314);
    expect(classify('Kostnadsränta', 1930)?.account).toBe(8423);
    expect(classify('Inbetalning bokförd 261113', 1930)?.account).toBe(1930);
    expect(classify('Moms okt 2026', 1930)?.account).toBe(2650);
    expect(classify('Debiterad preliminärskatt', 1930)?.account).toBe(2518);
    expect(classify('Något helt annat', 1930)).toBeNull();
    // Positivt belopp ökar skattekontot: 1630 debet.
    expect(entryLines(1_500_000, 1930)).toEqual([{ account: 1630, debitOre: 1_500_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 1_500_000 }]);
    expect(entryLines(-2_300, 8423)).toEqual([{ account: 8423, debitOre: 2_300, creditOre: 0 }, { account: 1630, debitOre: 0, creditOre: 2_300 }]);
    // Samma belopp: närmaste datum, en mot en.
    const m = matchEntries(
      [{ date: '2026-02-10', amountOre: 100 }, { date: '2026-02-20', amountOre: 100 }, { date: '2026-03-01', amountOre: 5 }],
      [{ date: '2026-02-19', amountOre: 100 }, { date: '2026-03-20', amountOre: 5 }]);
    expect([...m.keys()]).toEqual([1]);
  });

  it('förfallodagar', () => {
    expect(monthlyDue('2026-11')).toBe('2026-12-12');
    expect(monthlyDue('2026-12')).toBe('2027-01-17');
    expect(monthlyDue('2026-07')).toBe('2026-08-17');
  });
});

describe('skattekontot via API', () => {
  let db: Db;
  let owner: pg.Client;
  let ledger: FakeLedger;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };
  const url = `/clients/${IDS.alfa}`;
  const y = new Date().getUTCFullYear();
  const paste = [
    `${y}-01-02\tIngående saldo\t0\t10 000`,
    `${y}-02-10\tInbetalning\t15 000\t25 000`,
    `${y}-02-12\tKostnadsränta\t−23\t24 977`,
    `${y}-02-12\tMoms dec ${y - 1}\t−5 000\t19 977`,
  ].join('\n');

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    ledger = new FakeLedger();
    ledger.years = [{ id: String(y), from: `${y}-01-01`, to: `${y}-12-31` }];
    ledger.accountPlan = { [String(y)]: [
      { number: 1930, name: 'Företagskonto', ibOre: 5_000_000, sru: null },
      { number: 1630, name: 'Skattekonto', ibOre: 1_000_000, sru: null },
      { number: 2650, name: 'Momsskuld', ibOre: -500_000, sru: null },
      { number: 2081, name: 'Aktiekapital', ibOre: -5_500_000, sru: null }] };
    ledger.yearVoucherList = [{ externalId: 'A1', date: `${y}-02-09`, description: 'Inbetalning skattekonto', referenceType: 'MANUAL',
      rows: [{ account: 1630, debitOre: 1_500_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 1_500_000 }] }];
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

  it('läser in, stämmer av, bokför och ignorerar', async () => {
    const imp = (body: object) => app.inject({ method: 'POST', url: `${url}/tax-account/import`, headers: erik, payload: body });
    const dry = (await imp({ text: paste, dryRun: true })).json();
    expect(dry).toMatchObject({ rows: 4, from: `${y}-01-02`, to: `${y}-02-12`, balanceOre: 1_997_700, added: null });
    expect((await app.inject({ method: 'GET', url: `${url}/tax-account`, headers: erik })).json().skatteverket).toBeNull();
    expect((await imp({ text: paste })).json().added).toBe(4);
    expect((await imp({ text: paste })).json().added).toBe(0);
    expect((await imp({ text: 'inget här' })).statusCode).toBe(422);

    let s = (await app.inject({ method: 'GET', url: `${url}/tax-account`, headers: erik })).json();
    expect(s.skatteverket).toEqual({ balanceOre: 1_997_700, date: `${y}-02-12` });
    expect(s.ledger.atSkvDateOre).toBe(2_500_000);
    expect(s.differenceOre).toBe(-502_300);
    // Inbetalningen finns i bokföringen; räntan, momsen och nollraden saknas.
    expect(s.matchedCount).toBe(1);
    const byText = (t: string) => s.missing.find((x: { text: string }) => x.text.startsWith(t));
    expect(byText('Kostnadsränta').suggestion.account).toBe(8423);
    expect(byText('Moms').suggestion.account).toBe(2650);

    // Första försöket: verifikationen skapas men svaret uteblir. Nytt försök hittar den, ingen dubblett.
    ledger.failNextVoucher = true;
    const ids = [byText('Kostnadsränta').id, byText('Moms').id];
    const b1 = (await app.inject({ method: 'POST', url: `${url}/tax-account/book`, headers: erik, payload: { ids } })).json();
    expect(b1.booked).toBe(1);
    const b2 = (await app.inject({ method: 'POST', url: `${url}/tax-account/book`, headers: erik, payload: { ids } })).json();
    expect(b2.booked).toBe(1);
    expect(ledger.vouchers.filter((v) => v.description.startsWith('Skattekonto:'))).toHaveLength(2);

    s = (await app.inject({ method: 'GET', url: `${url}/tax-account`, headers: erik })).json();
    const rest = s.missing.find((x: { text: string }) => x.text === 'Ingående saldo');
    expect((await app.inject({ method: 'POST', url: `${url}/tax-account/${rest.id}/ignore`, headers: erik })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${url}/tax-account/${rest.id}/ignore`, headers: erik })).statusCode).toBe(422);
    s = (await app.inject({ method: 'GET', url: `${url}/tax-account`, headers: erik })).json();
    expect(s.missing).toHaveLength(0);
    expect(s.done.map((d: { status: string }) => d.status).sort()).toEqual(['booked', 'booked', 'ignored']);
  });
});
