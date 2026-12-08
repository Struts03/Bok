import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { costAccount, learn, limitFor, nameKey, namesMatch, vatRate, voucherCost, type HistoryInvoice, type HistoryVoucher } from '../src/domain/history.js';
import { facts4711, FakeLedger, IDS, resetDb, sources4711, tempStore } from './helpers.js';

/** En bokförd leverantörsfaktura i Fortnox: kostnad och moms i debet, leverantörsskuld i kredit. */
function inv(no: string, o: Partial<HistoryInvoice> & { account?: number; netOre?: number; rate?: number } = {}): HistoryInvoice {
  const net = o.netOre ?? 720000;
  const vat = Math.round((net * (o.rate ?? 25)) / 100);
  const { account = 6110, netOre: _n, rate: _r, ...rest } = o;
  return {
    externalId: no, supplierNo: '17', supplierOrgnr: '5560000001', supplierName: 'Nordisk Kontorsservice AB',
    date: '2026-06-03', currency: 'SEK', totalOre: net + vat, vatOre: vat,
    rows: [{ account, debitOre: net, creditOre: 0 }, { account: 2641, debitOre: vat, creditOre: 0 }, { account: 2440, debitOre: 0, creditOre: net + vat }],
    ...rest,
  };
}

/** Ett kortköp bokfört som verifikation: kostnad och moms i debet, banken i kredit. */
function ver(no: string, text: string, o: { account?: number; netOre?: number; rate?: number; date?: string } = {}): HistoryVoucher {
  const net = o.netOre ?? 640000;
  const vat = Math.round((net * (o.rate ?? 25)) / 100);
  return {
    externalId: `1:A${no}`, date: o.date ?? '2026-05-14', description: text, referenceType: 'MANUAL',
    rows: [{ account: o.account ?? 6110, debitOre: net, creditOre: 0 }, { account: 2641, debitOre: vat, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: net + vat }],
  };
}

describe('lärande ur historiken', () => {
  it('kostnadskontot och momssatsen räknas fram ur raderna', () => {
    expect(costAccount(inv('1').rows)).toBe(6110);
    expect(costAccount([...inv('1').rows, { account: 3740, debitOre: 0, creditOre: 40 }])).toBe(6110);
    expect(costAccount([{ account: 6110, debitOre: 500, creditOre: 0 }, { account: 5410, debitOre: 500, creditOre: 0 }])).toBeNull();
    expect(vatRate(1120000, 120000)).toBe(12);
    expect(vatRate(1000000, 200000)).toBe(25);
    expect(vatRate(1000000, 0)).toBe(0);
    expect(vatRate(1000000, 150000)).toBeNull();
  });

  it('föreslår en regel först när historiken är entydig', () => {
    const [ok] = learn([inv('1'), inv('2'), inv('3', { netOre: 800000 })]);
    expect(ok).toMatchObject({ account: 6110, vatRate: 25, matching: 3, maxTotalOre: 1000000 });
    expect(limitFor(ok!.maxTotalOre)).toBe(1250000);

    expect(learn([inv('1'), inv('2')])[0]).toMatchObject({ account: null, why: '2 av 3 fakturor som behövs' });
    const mixed = learn([inv('1'), inv('2'), inv('3'), inv('4', { account: 5410 }), inv('5', { account: 5410 })])[0];
    expect(mixed).toMatchObject({ account: null, why: 'Bara 3 av 5 fakturor på samma konto och moms' });
    expect(learn([inv('1', { currency: 'EUR' }), inv('2', { currency: 'EUR' }), inv('3', { currency: 'EUR' })])[0]!.account).toBeNull();
  });
});

describe('lärande ur verifikationer', () => {
  it('tar fram kostnaden ur en verifikation', () => {
    expect(voucherCost(ver('1', 'Kortköp X'))).toEqual({ account: 6110, totalOre: 800000, vatOre: 160000, vatRate: 25 });
    expect(voucherCost({ ...ver('1', 'x'), referenceType: 'SUPPLIERINVOICE' })).toBeNull();
    // Två kostnadskonton: ingen enkel kostnad.
    expect(voucherCost({ ...ver('1', 'x'), rows: [...ver('1', 'x').rows, { account: 5410, debitOre: 100, creditOre: 0 }] })).toBeNull();
    // Omvänd skattskyldighet: kontot men ingen momssats.
    const eu = { ...ver('1', 'x', { rate: 0 }), rows: [{ account: 6540, debitOre: 10000, creditOre: 0 }, { account: 2645, debitOre: 2500, creditOre: 0 }, { account: 2614, debitOre: 0, creditOre: 2500 }, { account: 1930, debitOre: 0, creditOre: 10000 }] };
    expect(voucherCost(eu)).toMatchObject({ account: 6540, vatRate: null });
  });

  it('känner igen leverantören i verifikationstexten', () => {
    expect(nameKey('Kortköp TELIA 2025-03-01')).toBe('telia');
    expect(nameKey('Nordisk Kontorsservice AB')).toBe('nordisk kontorsservice');
    expect(namesMatch('telia', 'telia mobil')).toBe(true);
    expect(namesMatch('adobe systems software ireland', 'adobe creative cld')).toBe(true);
    expect(namesMatch('svenska spel', 'svenska handelsbanken')).toBe(false);
    expect(namesMatch('telia', 'teliasonera')).toBe(false);
  });
});

describe('historiken från Fortnox via API', () => {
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
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  async function importHistory() {
    const r = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/history/import`, headers: erik });
    expect(r.statusCode).toBe(202);
    for (let i = 0; i < 50; i++) {
      const s = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/history`, headers: erik })).json();
      if (s.last.status !== 'running') return s;
      await new Promise((res) => setTimeout(res, 20));
    }
    throw new Error('Importen blev inte klar');
  }

  it('lär sig leverantören, och efter godkännande bokförs nästa faktura automatiskt', async () => {
    ledger.history = [inv('201', { netOre: 640000 }), inv('202'), inv('203'), inv('204', { supplierNo: '30', supplierOrgnr: null, supplierName: 'Utländsk AB' })];
    await owner.query(`UPDATE clients SET solo_mode = true WHERE id = '${IDS.alfa}'`);

    const s = await importHistory();
    expect(s.last).toMatchObject({ status: 'done', summary: { invoices: 4, proposed: 1, withoutOrgnr: 1 } });
    expect(s.last.summary.notLearned).toEqual([{ name: 'Utländsk AB', invoices: 1, why: 'Saknar svenskt org.nr i Fortnox' }]);
    expect(s.pendingLearned).toBe(1);

    const sup = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/suppliers`, headers: erik })).json().items;
    expect(sup).toHaveLength(1);
    expect(sup[0]).toMatchObject({ orgnr: '556000-0001', in_ledger: 3, history: 3, versions: [{ account: 6110, vat_rate: 25, mode: 'suggest', limit_ore: 1130000 }] });
    expect((await owner.query('SELECT ledger_supplier_no FROM suppliers')).rows[0].ledger_supplier_no).toBe('17');

    // Historiken räcker som bevis: ägaren godkänner alla förslag på en gång.
    const ok = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/history/approve`, headers: erik });
    expect(ok.json()).toEqual({ approved: 1, failed: 0, reasons: [] });

    const doc = await app.inject({
      method: 'POST', url: `/clients/${IDS.alfa}/documents`, headers: erik,
      payload: { filename: 'faktura_4711.pdf', mime: 'application/pdf', channel: 'email', contentBase64: Buffer.from('%PDF syntetisk').toString('base64') },
    });
    const facts = (({ channel, fields, ...f }) => f)(facts4711());
    const r = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents/${doc.json().documentId}/invoice`, headers: erik, payload: { facts, sources: sources4711() } });
    expect(r.json()).toMatchObject({ outcome: 'auto' });
  });

  it('utan ensamläge krävs en kollega, och en ny import dubblerar inget', async () => {
    ledger.history = [inv('201'), inv('202'), inv('203')];
    await importHistory();
    const ok = (await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/history/approve`, headers: erik })).json();
    expect(ok).toMatchObject({ approved: 0, failed: 1, reasons: ['Du föreslog regeln. En kollega måste godkänna den.'] });
    const sara = (await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/history/approve`, headers: { 'x-user-id': IDS.sara } })).json();
    expect(sara).toMatchObject({ approved: 1 });

    const again = await importHistory();
    expect(again.last.summary).toMatchObject({ invoices: 3, proposed: 0, alreadyHadRule: 1 });
    expect((await owner.query('SELECT count(*)::int AS n FROM ledger_history')).rows[0].n).toBe(3);
  });

  it('kortköp i verifikationerna ger en regel när leverantörens första faktura kommer', async () => {
    ledger.voucherHist = [
      ver('1', 'Kortköp NORDISK KONTORSSERVICE 2026-03'), ver('2', 'Kortköp NORDISK KONTORSSERVICE 2026-04'),
      ver('3', 'Kortköp NORDISK KONTORSSERVICE 2026-05'), ver('4', 'Lön maj', { account: 7210, rate: 0 }),
      { ...ver('5', 'Faktura 17'), referenceType: 'SUPPLIERINVOICE' },
    ];
    await owner.query(`UPDATE clients SET solo_mode = true WHERE id = '${IDS.alfa}'`);
    const s = await importHistory();
    expect(s.last.summary).toMatchObject({ invoices: 0, vouchers: 4, proposed: 0, proposedFromVouchers: 0 });
    expect(s.last.summary.recurring).toEqual([{ name: 'Kortköp NORDISK KONTORSSERVICE 2026-05', account: 6110, vatRate: 25, count: 3 }]);
    expect(s.pendingLearned).toBe(0);

    // Första fakturan: leverantören läggs upp med en föreslagen regel ur kortköpen och granskas.
    const doc = await app.inject({
      method: 'POST', url: `/clients/${IDS.alfa}/documents`, headers: erik,
      payload: { filename: 'faktura_4711.pdf', mime: 'application/pdf', channel: 'email', contentBase64: Buffer.from('%PDF syntetisk').toString('base64') },
    });
    const facts = (({ channel, fields, ...f }) => f)(facts4711());
    const r = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents/${doc.json().documentId}/invoice`, headers: erik, payload: { facts, sources: sources4711() } });
    expect(r.json()).toMatchObject({ outcome: 'consultant', reasons: ['RULE_NOT_AUTO'] });
    const sup = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/suppliers`, headers: erik })).json().items;
    expect(sup[0]).toMatchObject({ name: 'Nordisk Kontorsservice AB', in_ledger: 3, history: 3, versions: [{ account: 6110, vat_rate: 25, mode: 'suggest', limit_ore: 1000000 }] });

    const ok = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/history/approve`, headers: erik });
    expect(ok.json()).toEqual({ approved: 1, failed: 0, reasons: [] });
  });

  it('en leverantör utan matchande verifikationer läggs inte upp i förväg', async () => {
    ledger.voucherHist = [ver('1', 'Kortköp ANNAN BUTIK'), ver('2', 'Kortköp ANNAN BUTIK'), ver('3', 'Kortköp ANNAN BUTIK')];
    await importHistory();
    const doc = await app.inject({
      method: 'POST', url: `/clients/${IDS.alfa}/documents`, headers: erik,
      payload: { filename: 'faktura_4711.pdf', mime: 'application/pdf', channel: 'email', contentBase64: Buffer.from('%PDF syntetisk').toString('base64') },
    });
    const facts = (({ channel, fields, ...f }) => f)(facts4711());
    const r = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents/${doc.json().documentId}/invoice`, headers: erik, payload: { facts, sources: sources4711() } });
    expect(r.json().outcome).toBe('consultant');
    expect((await owner.query('SELECT count(*)::int AS n FROM suppliers')).rows[0].n).toBe(0);
  });
});
