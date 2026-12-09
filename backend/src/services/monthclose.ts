/**
 * Stängning av en månad: laddar det kontrollerna i domain/monthclose.ts behöver ur databasen.
 * Läser bara, skriver ingenting och anropar inte Fortnox.
 */
import { withClients, type Db, type Tx } from '../db/pool.js';
import { monthCloseReview, periodBounds, type MonthCloseInput } from '../domain/monthclose.js';
import { loadYear } from './yearend.js';

const KIND: Record<string, string> = { supplier_invoice: 'Leverantörsfaktura', voucher: 'Verifikation', supplier_payment: 'Betalning', customer_payment: 'Inbetalning' };

async function yearWithText(tx: Tx, y: { year_id: string; from: string; to: string }) {
  const { accounts, rows } = await loadYear(tx, y);
  const v = (await tx.query('SELECT external_id, description FROM ledger_vouchers WHERE year_id = $1', [y.year_id])).rows;
  return { from: y.from, to: y.to, accounts, rows, voucherText: new Map(v.map((x) => [x.external_id as string, x.description as string])) };
}

/** Senaste avslutade månaden, t.ex. 2026-11 den 9 december. */
export function defaultClosePeriod(today: string) {
  const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
}

export async function loadMonthCloseInput(tx: Tx, clientId: string, period: string, today: string): Promise<MonthCloseInput> {
  const p = periodBounds(period);
  const client = (await tx.query('SELECT bank_account FROM clients WHERE id = $1', [clientId])).rows[0];
  const yr = (await tx.query(
    `SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years WHERE from_date <= $1 AND to_date >= $1`, [p.to])).rows[0];
  const year = yr ? await yearWithText(tx, yr) : null;
  const py = yr ? (await tx.query(
    `SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years WHERE to_date = $1::date - 1`, [yr.from])).rows[0] : null;
  const prev = py ? await yearWithText(tx, py) : null;
  const lastSync = (await tx.query("SELECT max(finished_at) AS at FROM ledger_syncs WHERE status = 'done'")).rows[0].at as Date | null;
  const lastBokWrite = (await tx.query("SELECT max(state_changed_at) AS at FROM booking_intents WHERE state = 'booked'")).rows[0].at as Date | null;

  // Banken: senaste saldot till och med månadens slut, och hur långt kontoutdragen når.
  const bal = (await tx.query(
    `SELECT to_char(balance_date,'YYYY-MM-DD') AS d, balance_ore FROM bank_balances WHERE card_id IS NULL AND balance_date <= $1 ORDER BY balance_date DESC, created_at DESC LIMIT 1`, [p.to])).rows[0];
  const opening = (await tx.query(
    `SELECT to_char(balance_date,'YYYY-MM-DD') AS d, balance_ore FROM bank_balances WHERE card_id IS NULL AND balance_date < $1 ORDER BY balance_date DESC, created_at DESC LIMIT 1`, [p.from])).rows[0];
  const linesBetween = opening && bal ? Number((await tx.query(
    `SELECT coalesce(sum(amount_ore),0)::bigint AS s FROM bank_transactions WHERE card_id IS NULL AND booking_date > $1 AND booking_date <= $2`, [opening.d, bal.d])).rows[0].s) : 0;
  // Hur långt kontoutdragen når: utdragets period, eller rader efter månaden. Annars antas ett utdrag som
  // lästes in efter månadens slut och har rader i månaden täcka den ut, och det visas som antagande.
  const reach = (await tx.query(
    `SELECT to_char(greatest((SELECT max(period_to) FROM bank_imports WHERE card_id IS NULL), (SELECT max(booking_date) FROM bank_transactions WHERE card_id IS NULL)),'YYYY-MM-DD') AS d`)).rows[0].d as string | null;
  const lateImport = (await tx.query(
    `SELECT to_char(i.created_at,'YYYY-MM-DD') AS d, i.filename FROM bank_imports i
     WHERE i.card_id IS NULL AND i.created_at::date > $2 AND EXISTS (SELECT 1 FROM bank_transactions b WHERE b.import_id = i.id AND b.booking_date BETWEEN $1 AND $2)
     ORDER BY i.created_at DESC LIMIT 1`, [p.from, p.to])).rows[0];
  let coveredThrough = reach;
  let coverageNote: string | undefined;
  const coverageProven = !!reach && reach >= p.to;
  if (!coverageProven && lateImport) {
    coveredThrough = p.to;
    coverageNote = `${lateImport.filename}, inläst ${lateImport.d}, antas täcka hela månaden`;
  }

  const bankRows = (await tx.query(
    `SELECT id, to_char(booking_date,'YYYY-MM-DD') AS date, amount_ore, text, status, card_id FROM bank_transactions WHERE booking_date BETWEEN $1 AND $2`, [p.from, p.to])).rows
    .map((r) => ({ id: r.id, date: r.date, amountOre: Number(r.amount_ore), text: r.text, status: r.status, card: r.card_id != null }));
  const invoices = (await tx.query(
    `SELECT id, to_char(invoice_date,'YYYY-MM-DD') AS date, supplier_name, invoice_no, kind, total_ore, status FROM invoices
     WHERE status IN ('awaiting_review','blocked','awaiting_customer') AND invoice_date BETWEEN $1 AND $2`, [p.from, p.to])).rows
    .map((r) => ({ id: r.id, date: r.date, status: r.status, amountOre: Number(r.total_ore),
      text: `${r.kind === 'credit_note' ? 'Kreditfakturan' : 'Fakturan'} ${[r.supplier_name, r.invoice_no].filter(Boolean).join(' ')}`.trim() }));
  const documents = (await tx.query(
    `SELECT id, to_char(received_at,'YYYY-MM-DD') AS date, filename, extraction_status FROM documents
     WHERE extraction_status IN ('needs_human','failed') AND received_at::date BETWEEN $1 AND $2`, [p.from, p.to])).rows
    .map((r) => ({ id: r.id, date: r.date, text: r.filename, status: r.extraction_status }));
  const intents = (await tx.query(
    `SELECT w.id, w.kind, w.state, w.last_error, w.bank_transaction_id,
       to_char(coalesce(b.booking_date, i.invoice_date, (w.payload->'voucher'->>'transactionDate')::date, w.created_at::date),'YYYY-MM-DD') AS date,
       coalesce(b.amount_ore, i.total_ore, 0) AS amount, coalesce(b.text, i.supplier_name, w.payload->'voucher'->>'description', '') AS text
     FROM booking_intents w LEFT JOIN bank_transactions b ON b.id = w.bank_transaction_id LEFT JOIN invoices i ON i.id = w.invoice_id
     WHERE w.state NOT IN ('booked','failed')`)).rows
    .map((r) => ({ id: r.id, date: r.date, kind: r.kind, state: r.state, error: r.last_error, bankTransactionId: r.bank_transaction_id,
      amountOre: Number(r.amount), text: `${KIND[r.kind] ?? r.kind} ${r.text}`.trim() }));

  return {
    period, today, year, prev,
    lastSync: lastSync ? lastSync.toISOString() : null,
    lastBokWrite: lastBokWrite ? lastBokWrite.toISOString() : null,
    bankAccount: client.bank_account,
    bank: { balance: bal ? { date: bal.d, ore: Number(bal.balance_ore) } : null, opening: opening ? { date: opening.d, ore: Number(opening.balance_ore) } : null,
      linesBetweenOre: linesBetween, coveredThrough, coverageProven, coverageNote, rows: bankRows },
    invoices, documents, intents,
  };
}

export async function monthCloseStatus(db: Db, clientId: string, period: string, today = new Date().toISOString().slice(0, 10)) {
  const input = await withClients(db, [clientId], (tx) => loadMonthCloseInput(tx, clientId, period, today));
  return { ...monthCloseReview(input), checkedAt: new Date().toISOString(), lastSync: input.lastSync };
}
