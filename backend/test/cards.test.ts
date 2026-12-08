import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { cardPaymentLines, matchBankLine } from '../src/domain/bank.js';
import { ExtractionWorker } from '../src/extraction/worker.js';
import { OutboxWorker } from '../src/outbox/worker.js';
import { decideBankTransaction, importStatement, reconcileBank } from '../src/services/bank.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../src/services/rules.js';
import type { LocalDocumentStore } from '../src/storage/documents.js';
import { receiptPdf } from './fixtures/pdfs.js';
import { ERIK, FakeLedger, IDS, resetDb, SARA, tempStore } from './helpers.js';

describe('kort, rena funktioner', () => {
  const none = { payables: [], receipts: [], rules: [] };
  it('kortfakturan känns igen på företagskontot, men inte om två kort passar', () => {
    const l = { date: '2026-12-28', amountOre: -46_800, text: 'EUROCARD FAKTURA 2611' };
    expect(matchBankLine(l, { ...none, cardsToPay: [{ cardId: 'k1', pattern: 'eurocard' }] })).toMatchObject({ kind: 'card_payment', cardId: 'k1', sure: true });
    expect(matchBankLine(l, { ...none, cardsToPay: [{ cardId: 'k1', pattern: 'EUROCARD' }, { cardId: 'k2', pattern: 'FAKTURA' }] }).kind).toBe('none');
    expect(cardPaymentLines(-46_800, 1930, 2890)).toEqual([
      { account: 2890, debitOre: 46_800, creditOre: 0 },
      { account: 1930, debitOre: 0, creditOre: 46_800 },
    ]);
  });

  it('inbetalningen på kortets utdrag kopplas till betalningen från banken inom tio dagar', () => {
    const made = [{ bankTransactionId: 'b1', amountOre: 46_800, date: '2026-12-28' }];
    const l = (date: string, amountOre = 46_800) => ({ date, amountOre, text: 'INBETALNING TACK' });
    expect(matchBankLine(l('2026-12-30'), { ...none, cardId: 'k1', cardPaymentsMade: made })).toMatchObject({ kind: 'card_payment', bankTransactionId: 'b1', sure: true });
    expect(matchBankLine(l('2027-01-15'), { ...none, cardId: 'k1', cardPaymentsMade: made }).kind).toBe('none');
    expect(matchBankLine(l('2026-12-30', 10_000), { ...none, cardId: 'k1', cardPaymentsMade: made })).toMatchObject({ kind: 'none', why: /Återbetalning/ });
  });
});

let db: Db;
let owner: pg.Client;
let store: LocalDocumentStore;
let ledger: FakeLedger;
let extraction: ExtractionWorker;
let app: ReturnType<typeof buildApp>;
const erik = { 'x-user-id': IDS.erik };

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  store = await tempStore();
  ledger = new FakeLedger();
  extraction = new ExtractionWorker(db, store, () => ledger, { requireTwoMethods: false });
  app = buildApp({ db, store, ledgerFor: () => ledger, stateSecret: 's', devAuth: true, extraction });
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

const outbox = () => new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 }).runOnce();
const csv = (rows: string[]) => Buffer.from(['Bokföringsdag;Beskrivning;Referens;Belopp', ...rows].join('\n'));
const bank = async () => (await owner.query(`SELECT id, text, status, invoice_id, card_id, version, match FROM bank_transactions ORDER BY booking_date, amount_ore, card_id NULLS FIRST`)).rows;
const byText = async (t: string) => (await bank()).find((r) => r.text.includes(t))!;

async function eurocard(client = IDS.alfa) {
  const r = await app.inject({ method: 'POST', url: `/clients/${client}/cards`, headers: erik, payload: { name: 'Eurocard', last4: '4417', kind: 'credit', account: 2890, paymentPattern: 'EUROCARD' } });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
}

/** Hörnets har en automatisk regel, så kvittot bokas direkt. */
async function autoRule() {
  const supplierId = await createSupplier(db, ERIK, IDS.alfa, { orgnr: '556720-4416', name: 'Hörnets Järn & Färg AB' });
  const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account: 5410, vatRate: 25, limitOre: 500_000, mode: 'suggest' });
  await approveRuleVersion(db, SARA, IDS.alfa, ruleVersionId, 'auto');
}

let n = 0;
async function receipt(pay: { paidWith?: 'company_card' | 'own_money'; cardId?: string | null } = {}, date = '2026-12-04') {
  const r = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents?extract=now`, headers: erik, payload: {
    filename: 'kvitto.pdf', mime: 'application/pdf', channel: 'photo', contentBase64: (await receiptPdf({ receiptNo: String(90000 + n++), date })).toString('base64'), ...pay,
  } });
  expect(r.statusCode).toBe(201);
  return r.json().extraction.invoiceId as string;
}
const creditLine = async (invoiceId: string) => {
  const p = (await owner.query('SELECT payload FROM booking_intents WHERE invoice_id = $1', [invoiceId])).rows[0].payload;
  return p.voucher.lines.find((l: { creditOre: number }) => l.creditOre > 0).account as number;
};

describe('kreditkort', () => {
  it('kvitto med kreditkortet krediteras kortets konto; standardkortet gäller när inget sägs', async () => {
    await autoRule();
    const card = await eurocard();
    // Olika datum, annars ser kvittona ut som dubbletter och granskas.
    expect(await creditLine(await receipt({ paidWith: 'company_card', cardId: card }, '2026-12-01'))).toBe(2890);
    expect(await creditLine(await receipt({ paidWith: 'company_card' }, '2026-12-02'))).toBe(1930); // bankkortet, uttryckligen
    expect(await creditLine(await receipt({}, '2026-12-03'))).toBe(1930); // inget sagt, bankkortet är standard

    const list = await app.inject({ method: 'PATCH', url: `/clients/${IDS.alfa}/cards/${card}`, headers: erik, payload: { makeDefault: true } });
    expect(list.json()).toMatchObject({ bankCard: { account: 1930, onBank: true, is_default: false }, cards: [{ id: card, is_default: true, receipts: 1 }] });
    const viaDefault = await receipt({}, '2026-12-05');
    expect(await creditLine(viaDefault)).toBe(2890);
    expect((await owner.query('SELECT card_id FROM invoices WHERE id = $1', [viaDefault])).rows[0].card_id).toBe(card);
    expect(await creditLine(await receipt({ paidWith: 'own_money' }, '2026-12-06'))).toBe(2893);

    // Ett inaktiverat kort är inte standard längre.
    await app.inject({ method: 'PATCH', url: `/clients/${IDS.alfa}/cards/${card}`, headers: erik, payload: { active: false } });
    expect(await creditLine(await receipt({}, '2026-12-07'))).toBe(1930);
  });

  it('kortets kontoutdrag: köpet kopplas till kvittot, inget kvitto ger en fråga som nämner kortet', async () => {
    const card = await eurocard();
    const rec = await receipt({ paidWith: 'company_card', cardId: card });
    const r = await importStatement(db, ERIK, IDS.alfa, { filename: 'eurocard.csv', bytes: csv(['2026-12-05;HORNETS JARN & FA;;-349,00', '2026-12-01;SPOTIFY P2A1B;;-119,00']) }, { today: '2026-12-10', cardId: card });
    expect(r.matched).toMatchObject({ receipts: 1, questions: 1 });
    expect(await byText('HORNETS')).toMatchObject({ status: 'matched', invoice_id: rec, card_id: card });
    const q = (await owner.query('SELECT text FROM questions')).rows[0].text;
    expect(q).toContain('(Eurocard ····4417: SPOTIFY P2A1B)');

    // Samma köp på företagskontot kopplas inte till kreditkortets kvitto.
    await importStatement(db, ERIK, IDS.alfa, { filename: 'bank.csv', bytes: csv(['2026-12-05;HORNETS JARN & FA;;-349,00']) }, { today: '2026-12-05' });
    expect((await bank()).filter((b) => b.text.includes('HORNETS')).map((b) => [b.card_id, b.status])).toEqual([[null, 'unmatched'], [card, 'matched']]);
  });

  it('kortfakturan betalas: skulden flyttas till banken en gång, och kortets inbetalning bokförs inte igen', async () => {
    const card = await eurocard();
    await owner.query(`UPDATE clients SET auto_limit_ore = 0 WHERE id = '${IDS.alfa}'`); // gränsen gäller inte överföringen
    const r = await importStatement(db, ERIK, IDS.alfa, { filename: 'bank.csv', bytes: csv(['2026-12-28;EUROCARD FAKTURA 2611;;-468,00']) }, { today: '2026-12-28' });
    expect(r.matched.cardPayments).toBe(1);
    await outbox();
    expect(ledger.vouchers).toHaveLength(1);
    expect(ledger.vouchers[0]!.description).toMatch(/^Betalning Eurocard ····4417/);
    const lines = async (t: string) => (await owner.query('SELECT payload FROM booking_intents WHERE bank_transaction_id = $1', [(await byText(t)).id])).rows[0].payload.voucher.lines;
    expect(await lines('EUROCARD')).toEqual(cardPaymentLines(-46_800, 1930, 2890));

    const c = await importStatement(db, ERIK, IDS.alfa, { filename: 'kort.csv', bytes: csv(['2026-12-30;INBETALNING TACK;;468,00']) }, { today: '2026-12-30', cardId: card });
    expect(c.matched.cardPayments).toBe(1);
    const pay = await byText('INBETALNING');
    expect(pay).toMatchObject({ status: 'matched', match: { kind: 'card_payment', bankTransactionId: (await byText('EUROCARD')).id } });
    await reconcileBank(db, IDS.alfa, 't', { today: '2027-01-10' });
    await outbox();
    expect(ledger.vouchers).toHaveLength(1);
  });

  it('konsultens beslut på kortets rader bokas mot kortets konto, och kvitton på andra kort kopplas inte', async () => {
    const card = await eurocard();
    const bankCardReceipt = await receipt({ paidWith: 'company_card' });
    await importStatement(db, ERIK, IDS.alfa, { filename: 'kort.csv', bytes: csv(['2026-12-03;ADOBE *CREATIVE;;-299,00', '2026-12-04;HORNETS JARN & FA;;-349,00']) }, { today: '2026-12-04', cardId: card });
    const adobe = await byText('ADOBE');
    await decideBankTransaction(db, ERIK, IDS.alfa, adobe.id, adobe.version, { action: 'book', account: 5420, vatRate: 25 });
    const hornets = await byText('HORNETS');
    await expect(decideBankTransaction(db, ERIK, IDS.alfa, hornets.id, hornets.version, { action: 'match', invoiceId: bankCardReceipt })).rejects.toThrow(/annat kort än Eurocard ····4417/);
    const cands = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/bank/${hornets.id}/candidates`, headers: erik })).json();
    expect(cands).toEqual([]);
    await outbox();
    expect(ledger.vouchers[0]!.description).toMatch(/^Eurocard ····4417: ADOBE \*CREATIVE/);
    const p = (await owner.query('SELECT payload FROM booking_intents WHERE bank_transaction_id = $1', [adobe.id])).rows[0].payload;
    expect(p.voucher.lines.at(-1)).toEqual({ account: 2890, debitOre: 0, creditOre: 29_900 });
  });

  it('översikten per källa, och kort som inte går att använda', async () => {
    const card = await eurocard();
    await importStatement(db, ERIK, IDS.alfa, { filename: 'kort.csv', bytes: csv(['2026-12-03;ADOBE *CREATIVE;;-299,00']) }, { today: '2026-12-04', cardId: card });
    await importStatement(db, ERIK, IDS.alfa, { filename: 'bank.csv', bytes: csv(['2026-12-05;PRIS ENL SPEC AVGIFT;;-125,00']) }, { today: '2026-12-05' });
    const get = async (source: string) => (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/bank?filter=all&source=${source}`, headers: erik })).json();
    expect((await get('bank')).transactions.map((t: { text: string }) => t.text)).toEqual(['PRIS ENL SPEC AVGIFT']);
    const k = await get(card);
    expect(k.transactions.map((t: { text: string }) => t.text)).toEqual(['ADOBE *CREATIVE']);
    expect(k.imports).toHaveLength(1);
    expect(k.sources.map((s: { name: string; open: number }) => [s.name, s.open])).toEqual([['Företagskontot', 1], ['Eurocard', 1]]);

    // Ett bankkort har inget eget utdrag, ett annat bolags kort finns inte här.
    const debit = (await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/cards`, headers: erik, payload: { name: 'Visa', kind: 'debit', account: 1930 } })).json().id;
    await expect(importStatement(db, ERIK, IDS.alfa, { filename: 'x.csv', bytes: csv(['2026-12-03;X;;-1,00']) }, { cardId: debit })).rejects.toThrow(/kreditkort/);
    const beta = await eurocard(IDS.beta);
    const up = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents`, headers: erik, payload: { filename: 'k.pdf', mime: 'application/pdf', channel: 'photo', contentBase64: 'JVBERg==', paidWith: 'company_card', cardId: beta } });
    expect(up.statusCode).toBe(422);
    // Kreditkort på ett tillgångskonto, eller utan namn, nekas.
    const bad = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/cards`, headers: erik, payload: { name: 'Amex', kind: 'credit', account: 1930 } });
    expect(bad.statusCode).toBe(400);
  });
});
