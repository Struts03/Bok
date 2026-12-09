/**
 * Skrivspärren: skrivningar till Fortnox som väntar på godkännande (held) eller där det är osäkert
 * om de redan finns i Fortnox (verify). Här godkänner, kontrollerar och slänger en människa dem.
 */
import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import type { LedgerPort, LedgerRef } from '../ledger/port.js';
import type { IntentPayload } from '../outbox/worker.js';
import { ConflictError, NotAllowedError } from './invoices.js';

type Actor = { id: string; name: string };
const kr = (o: number) => `${(o / 100).toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kr`;

export interface PendingWrite {
  id: string; clientId: string; clientName: string; state: 'held' | 'verify'; kind: string;
  date: string; amountOre: number; title: string; lines: Array<{ account: number; debitOre: number; creditOre: number }>;
  error: string | null; bankText: string | null; invoiceId: string | null; bankTransactionId: string | null; createdAt: string;
}

/** Vad skrivningen gör, i klartext, med konteringen. */
export function describeIntent(kind: string, p: IntentPayload, bankAccount: number) {
  if (kind === 'supplier_payment') {
    const s = p.supplierPayment!;
    return { date: s.paymentDate, amountOre: s.amountOre, title: `Registrera betalning ${kr(s.amountOre)} på leverantörsfaktura ${s.invoiceRef}`,
      lines: [{ account: 2440, debitOre: s.amountOre, creditOre: 0 }, { account: s.bankAccount, debitOre: 0, creditOre: s.amountOre }] };
  }
  if (kind === 'customer_payment') {
    const c = p.customerPayment!;
    return { date: c.paymentDate, amountOre: c.amountOre, title: `Registrera inbetalning ${kr(c.amountOre)} på kundfaktura ${c.invoiceNumber}`,
      lines: [{ account: c.bankAccount, debitOre: c.amountOre, creditOre: 0 }, { account: 1510, debitOre: 0, creditOre: c.amountOre }] };
  }
  if (kind === 'supplier_invoice') {
    const s = p.supplierInvoice!;
    return { date: s.invoiceDate, amountOre: s.totalOre, title: `Registrera leverantörsfaktura ${s.invoiceNo} från ${s.supplier.name} på ${kr(s.totalOre)}`,
      lines: s.lines.map((l) => ({ account: l.account, debitOre: l.debitOre, creditOre: l.creditOre })) };
  }
  const v = p.voucher!;
  const amount = v.lines.reduce((a, l) => a + l.debitOre, 0);
  void bankAccount;
  return { date: v.transactionDate, amountOre: amount, title: `Verifikation i serie ${v.series}: ${v.description}`,
    lines: v.lines.map((l) => ({ account: l.account, debitOre: l.debitOre, creditOre: l.creditOre })) };
}

export async function pendingWrites(tx: Tx): Promise<PendingWrite[]> {
  const r = await tx.query(
    `SELECT bi.id, bi.client_id, c.name AS client_name, c.bank_account, bi.state, bi.kind, bi.payload, bi.last_error, bi.invoice_id, bi.bank_transaction_id,
            b.text AS bank_text, bi.created_at
     FROM booking_intents bi JOIN clients c ON c.id = bi.client_id LEFT JOIN bank_transactions b ON b.id = bi.bank_transaction_id
     WHERE bi.state IN ('held','verify') ORDER BY bi.state = 'verify' DESC, bi.created_at`);
  return r.rows.map((x) => ({
    id: x.id, clientId: x.client_id, clientName: x.client_name, state: x.state, kind: x.kind, ...describeIntent(x.kind, x.payload, x.bank_account),
    error: x.last_error, bankText: x.bank_text, invoiceId: x.invoice_id, bankTransactionId: x.bank_transaction_id, createdAt: x.created_at,
  }));
}

async function load(tx: Tx, id: string) {
  const r = (await tx.query('SELECT * FROM booking_intents WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!r) throw new NotAllowedError('Skrivningen finns inte');
  return r;
}

/** Godkänn en skrivning som hålls kvar: utkorgen skickar den. */
export async function releaseWrite(db: Db, user: Actor, clientId: string, id: string) {
  return withClients(db, [clientId], async (tx) => {
    const r = await load(tx, id);
    if (r.state !== 'held') throw new ConflictError('Skrivningen väntar inte på godkännande längre');
    await tx.query(`UPDATE booking_intents SET state = 'planned', released_by = $2, released_at = now(), approved_by = coalesce(approved_by, $2), state_changed_at = now() WHERE id = $1`, [id, user.id]);
    await audit(tx, { clientId, actor: user.name, entity: 'booking_intent', entityId: id, action: 'held->planned', data: { released: true } });
    return { ok: true };
  });
}

/**
 * Avgör en osäker skrivning, eller släng en som väntar.
 * ours: betalningen finns redan i Fortnox (nummer anges); den knyts till skrivningen och bokförs, ingen ny skrivning.
 * resend: den finns inte i Fortnox; skicka den.
 * discard: skicka den inte. Fakturan eller bankraden går tillbaka till granskning.
 */
export async function resolveWrite(db: Db, ledger: LedgerPort, user: Actor, clientId: string, id: string, d: { action: 'ours' | 'resend' | 'discard'; number?: string; note?: string }) {
  // Kontrollera numret i Fortnox innan något ändras.
  let ref: LedgerRef | null = null;
  if (d.action === 'ours') {
    const r = await withClients(db, [clientId], (tx) => load(tx, id));
    const p = r.payload as IntentPayload;
    if (!d.number || !ledger.paymentsOn || !(r.kind === 'supplier_payment' || r.kind === 'customer_payment')) throw new NotAllowedError('Bara betalningar kan knytas till en befintlig post i Fortnox');
    const invoiceRef = p.supplierPayment?.invoiceRef ?? p.customerPayment!.invoiceNumber;
    const amount = (p.supplierPayment ?? p.customerPayment)!.amountOre;
    const hit = (await ledger.paymentsOn(p.supplierPayment ? 'supplier' : 'customer', invoiceRef)).find((x) => x.number === d.number);
    if (!hit) throw new NotAllowedError(`Betalning ${d.number} finns inte på fakturan ${invoiceRef} i Fortnox`);
    if (hit.amountOre !== amount) throw new NotAllowedError(`Betalning ${d.number} är på ${kr(hit.amountOre)}, inte ${kr(amount)}`);
    ref = p.supplierPayment ? { kind: 'supplier_payment', number: hit.number, invoiceRef } : { kind: 'customer_payment', number: hit.number, invoiceNumber: invoiceRef };
  }
  return withClients(db, [clientId], async (tx) => {
    const r = await load(tx, id);
    if (d.action !== 'discard' && r.state !== 'verify') throw new ConflictError('Skrivningen väntar inte på kontroll längre');
    if (d.action === 'discard' && r.state !== 'verify' && r.state !== 'held') throw new ConflictError('Skrivningen kan inte slängas i det här läget');
    if (d.action === 'ours') {
      await tx.query(`UPDATE booking_intents SET state = 'created', ledger_ref = $2, last_error = NULL, state_changed_at = now() WHERE id = $1`, [id, JSON.stringify(ref)]);
    } else if (d.action === 'resend') {
      await tx.query(`UPDATE booking_intents SET state = 'planned', last_error = NULL, reconcile_attempts = 0, send_attempts = 0, released_by = $2, released_at = now(), state_changed_at = now() WHERE id = $1`, [id, user.id]);
    } else {
      const note = d.note?.trim() || 'Slängd i Att göra';
      await tx.query(`UPDATE booking_intents SET state = 'failed', last_error = $2, state_changed_at = now() WHERE id = $1`, [id, note]);
      if (r.invoice_id) await tx.query(`UPDATE invoices SET status = 'awaiting_review', version = version + 1 WHERE id = $1`, [r.invoice_id]);
      if (r.bank_transaction_id) await tx.query(`UPDATE bank_transactions SET status = 'awaiting_review', note = $2, version = version + 1 WHERE id = $1`, [r.bank_transaction_id, note]);
    }
    const to = d.action === 'ours' ? 'created' : d.action === 'resend' ? 'planned' : 'failed';
    await audit(tx, { clientId, actor: user.name, entity: 'booking_intent', entityId: id, action: `${r.state}->${to}`, data: { decision: d.action, number: d.number, note: d.note } });
    return { ok: true };
  });
}

/** Betalningar som finns på fakturan i Fortnox, för att välja "den här är vår". */
export async function writeCandidates(db: Db, ledger: LedgerPort, clientId: string, id: string) {
  const r = await withClients(db, [clientId], (tx) => load(tx, id));
  const p = r.payload as IntentPayload;
  if (!ledger.paymentsOn || !(p.supplierPayment || p.customerPayment)) return [];
  return ledger.paymentsOn(p.supplierPayment ? 'supplier' : 'customer', p.supplierPayment?.invoiceRef ?? p.customerPayment!.invoiceNumber);
}
