import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { OutboxWorker } from '../src/outbox/worker.js';
import { importStatement } from '../src/services/bank.js';
import { ERIK, FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

let db: Db;
let owner: pg.Client;
let ledger: FakeLedger;

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  ledger = new FakeLedger();
  await owner.query('UPDATE clients SET write_approval = true WHERE id = $1', [IDS.alfa]);
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

const outbox = async () => new OutboxWorker(db, () => ledger, await tempStore(), { reconcileGraceMs: 0 }).runOnce();
const csv = (rows: string[]) => Buffer.from(['Bokföringsdag;Beskrivning;Referens;Belopp', ...rows].join('\n'));
const fx = (givenNumber: string, supplierName: string, balanceOre: number, ocr: string | null = null) => ({
  givenNumber, supplierNo: '9', supplierName, invoiceNo: `F${givenNumber}`, ocr, date: '2026-11-20', dueDate: '2026-12-10',
  currency: 'SEK', totalOre: balanceOre, balanceOre, booked: true,
});
const intent = async () => (await owner.query('SELECT id, state, last_error FROM booking_intents ORDER BY created_at DESC LIMIT 1')).rows[0];
const erik = { 'x-user-id': IDS.erik, 'x-bok': '1' };
const url = `/clients/${IDS.alfa}`;

/** Ett kontoutdrag med en säker betalning av leverantörsfaktura 207 i Fortnox. */
async function payment207() {
  ledger.extraPayables.push(fx('207', 'Elbolaget Norr AB', 125_000, '551200'));
  const r = await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-09;BG ELBOLAGET NORR;551200;-1 250,00']) },
    { today: '2026-12-09', payables: await ledger.unpaidSupplierInvoices() });
  expect(r.matched.payments).toBe(1);
}

describe('skrivspärren', () => {
  it('en automatisk betalning skickas inte förrän den godkänts i Att göra', async () => {
    await payment207();
    expect((await intent()).state).toBe('held');
    await outbox();
    expect(ledger.paymentCalls).toBe(0);
    const app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
    const q = (await app.inject({ method: 'GET', url: '/queue', headers: erik })).json();
    expect(q.writes).toHaveLength(1);
    expect(q.writes[0]).toMatchObject({ state: 'held', kind: 'supplier_payment', amountOre: 125_000, date: '2026-12-09',
      lines: [{ account: 2440, debitOre: 125_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 125_000 }] });
    expect(q.writes[0].title).toMatch(/leverantörsfaktura 207/);
    const rel = await app.inject({ method: 'POST', url: `${url}/writes/${q.writes[0].id}/release`, headers: erik });
    expect(rel.statusCode, rel.body).toBe(200);
    // Två godkännanden av samma skrivning krockar.
    expect((await app.inject({ method: 'POST', url: `${url}/writes/${q.writes[0].id}/release`, headers: erik })).statusCode).toBe(409);
    await outbox();
    expect(ledger.payments).toEqual([{ number: '1', invoiceRef: '207', amountOre: 125_000, date: '2026-12-09', bankAccount: 1930, booked: true }]);
    const log = (await owner.query("SELECT actor, action FROM audit_events WHERE entity = 'booking_intent' ORDER BY id")).rows.map((x) => `${x.actor}:${x.action}`);
    expect(log).toContain('Erik H.:held->planned');
  });

  it('en timeout skickas inte igen av sig själv: den går till kontroll, och "finns inte" skickar en gång till', async () => {
    await payment207();
    const app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
    const id = (await intent()).id;
    await app.inject({ method: 'POST', url: `${url}/writes/${id}/release`, headers: erik });
    ledger.failNextPayment = 'timeout_before_create';
    for (let k = 0; k < 5; k++) await outbox();
    expect(ledger.paymentCalls).toBe(1);
    expect(await intent()).toMatchObject({ state: 'verify', last_error: expect.stringMatching(/Kontrollera i Fortnox/) });
    // Fortsätter utkorgen arbeta händer inget.
    await outbox();
    expect(ledger.paymentCalls).toBe(1);
    const res = await app.inject({ method: 'POST', url: `${url}/writes/${id}/resolve`, headers: erik, payload: { action: 'resend' } });
    expect(res.statusCode, res.body).toBe(200);
    await outbox();
    expect(ledger.paymentCalls).toBe(2);
    expect(ledger.payments).toHaveLength(1);
    expect((await intent()).state).toBe('booked');
  });

  it('Fortnox har redan en betalning två dagar senare: ingen ny skrivning, och "den här är vår" knyter den', async () => {
    await payment207();
    // Fortnox bankkoppling registrerade betalningen med valutadagen.
    ledger.extraPayables[0]!.balanceOre = 250_000;
    ledger.payments.push({ number: '50', invoiceRef: '207', amountOre: 125_000, date: '2026-12-11', bankAccount: 1930, booked: true });
    const app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
    const id = (await intent()).id;
    await app.inject({ method: 'POST', url: `${url}/writes/${id}/release`, headers: erik });
    await outbox();
    expect(ledger.paymentCalls).toBe(0);
    expect(await intent()).toMatchObject({ state: 'verify', last_error: expect.stringMatching(/nr 50 den 2026-12-11/) });
    const c = (await app.inject({ method: 'GET', url: `${url}/writes/${id}/candidates`, headers: erik })).json();
    expect(c.payments).toEqual([{ number: '50', amountOre: 125_000, date: '2026-12-11', info: '' }]);
    // Fel nummer avvisas innan något ändras.
    expect((await app.inject({ method: 'POST', url: `${url}/writes/${id}/resolve`, headers: erik, payload: { action: 'ours', number: '99' } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url: `${url}/writes/${id}/resolve`, headers: erik, payload: { action: 'ours', number: '50' } })).statusCode).toBe(200);
    await outbox();
    expect(ledger.paymentCalls).toBe(0);
    expect((await intent()).state).toBe('booked');
    expect((await owner.query("SELECT status FROM bank_transactions")).rows[0].status).toBe('booked');
  });

  it('det som återstår på fakturan är mindre än betalningen: kontroll i stället för skrivning', async () => {
    await payment207();
    ledger.extraPayables[0]!.balanceOre = 100_000;
    const app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
    const id = (await intent()).id;
    await app.inject({ method: 'POST', url: `${url}/writes/${id}/release`, headers: erik });
    await outbox();
    expect(ledger.paymentCalls).toBe(0);
    expect(await intent()).toMatchObject({ state: 'verify', last_error: expect.stringMatching(/återstår 1\s000,00 kr/) });
    // Släng: bankraden går tillbaka till granskning.
    expect((await app.inject({ method: 'POST', url: `${url}/writes/${id}/resolve`, headers: erik, payload: { action: 'discard', note: 'Delbetald i Fortnox' } })).statusCode).toBe(200);
    expect((await owner.query("SELECT status, note FROM bank_transactions")).rows[0]).toEqual({ status: 'awaiting_review', note: 'Delbetald i Fortnox' });
    expect((await intent()).state).toBe('failed');
  });

  it('utan spärren fungerar utkorgen som förut', async () => {
    await owner.query('UPDATE clients SET write_approval = false');
    await payment207();
    expect((await intent()).state).toBe('planned');
    await outbox();
    expect(ledger.payments).toHaveLength(1);
  });
});
