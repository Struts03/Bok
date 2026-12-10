/**
 * Att göra för ett bolag: allt som behöver ägaren, en rad i taget, med Boks förslag.
 * Skrivningar att godkänna, bankrader, fakturor och underlag, och det månadens kontroller hittar.
 */
import { withClients, type Db, type Tx } from '../db/pool.js';
import { suggestFromHistory, type HistoryVoucher } from '../domain/learn.js';
import { monthCloseReview } from '../domain/monthclose.js';
import { defaultClosePeriod, loadMonthCloseInput } from './monthclose.js';
import { pendingWrites } from './writegate.js';


/** Boks förslag för en bankrad, i den form bankens beslut tar emot. */
export type BankProposal =
  | { action: 'book'; account: number; vatRate: number; label: string; why: string; sure: boolean }
  | { action: 'match'; invoiceId: string; label: string; why: string; sure: boolean }
  | { action: 'ledger_payment'; givenNumber: string; label: string; why: string; sure: boolean }
  | { action: 'customer_payment'; invoiceNumber: string; label: string; why: string; sure: boolean };

async function history(tx: Tx, bankAccount: number): Promise<HistoryVoucher[]> {
  const rows = (await tx.query(
    `SELECT v.external_id, to_char(v.voucher_date,'YYYY-MM-DD') AS d, v.description, r.account, r.debit_ore, r.credit_ore
     FROM ledger_vouchers v JOIN ledger_rows r ON r.voucher_id = v.id
     WHERE v.id IN (SELECT voucher_id FROM ledger_rows WHERE account = $1)`, [bankAccount])).rows;
  // Banktexten för rader som redan parats med en verifikation säger mer än verifikationens egen text.
  const bankText = new Map<string, string>((await tx.query(
    `SELECT ledger_voucher, text FROM bank_transactions WHERE ledger_voucher IS NOT NULL`)).rows.map((r) => [r.ledger_voucher, r.text]));
  const m = new Map<string, HistoryVoucher>();
  for (const r of rows) {
    const v = m.get(r.external_id) ?? { voucher: r.external_id, date: r.d, text: [r.description, bankText.get(r.external_id)].filter(Boolean).join(' '), lines: [] as HistoryVoucher['lines'] };
    v.lines.push({ account: r.account, debitOre: Number(r.debit_ore), creditOre: Number(r.credit_ore) });
    m.set(r.external_id, v);
  }
  return [...m.values()];
}

export async function todoFor(db: Db, clientId: string, today = new Date().toISOString().slice(0, 10)) {
  return withClients(db, [clientId], async (tx) => {
    const client = (await tx.query('SELECT id, name, bank_account FROM clients WHERE id = $1', [clientId])).rows[0];
    if (!client) return null;
    const writes = await pendingWrites(tx);

    const rules = new Map((await tx.query('SELECT id, pattern, account, vat_rate FROM bank_rules')).rows.map((r) => [r.id, r]));
    const hist = await history(tx, client.bank_account);
    const names = new Map((await tx.query('SELECT DISTINCT ON (number) number, name FROM ledger_accounts ORDER BY number, year_id DESC')).rows.map((r) => [r.number, r.name]));
    const acct = (a: number) => `${a}${names.get(a) ? ` ${names.get(a)}` : ''}`;
    const bankRows = (await tx.query(
      `SELECT b.id, to_char(b.booking_date,'YYYY-MM-DD') AS date, b.amount_ore, b.text, b.reference, b.status, b.match, b.version, b.card_id, b.note,
              k.name AS card_name, q.text AS question, q.answer
       FROM bank_transactions b LEFT JOIN cards k ON k.id = b.card_id
       LEFT JOIN LATERAL (SELECT * FROM questions WHERE bank_transaction_id = b.id ORDER BY created_at DESC LIMIT 1) q ON true
       WHERE b.status IN ('unmatched','awaiting_customer','awaiting_review') ORDER BY b.booking_date, b.created_at`)).rows;
    const bank = bankRows.map((b) => {
      const amountOre = Number(b.amount_ore);
      const m = b.match as { kind: string; sure?: boolean; why?: string; ruleId?: string; invoiceId?: string; invoiceNumber?: string } | null;
      let proposal: BankProposal | null = null;
      if (m?.kind === 'rule' && m.ruleId && rules.get(m.ruleId)) {
        const r = rules.get(m.ruleId)!;
        proposal = { action: 'book', account: r.account, vatRate: Number(r.vat_rate), label: `Bokför på ${acct(r.account)}${Number(r.vat_rate) ? `, moms ${Number(r.vat_rate)} %` : ''}`, why: `Bankregeln "${r.pattern}"`, sure: false };
      } else if (m?.kind === 'supplier_payment' && m.invoiceId?.startsWith('fx:')) {
        proposal = { action: 'ledger_payment', givenNumber: m.invoiceId.slice(3), label: `Betalning av leverantörsfaktura ${m.invoiceId.slice(3)} i Fortnox`, why: m.why ?? '', sure: !!m.sure };
      } else if ((m?.kind === 'supplier_payment' || m?.kind === 'receipt') && m.invoiceId) {
        proposal = { action: 'match', invoiceId: m.invoiceId, label: m.kind === 'receipt' ? 'Koppla till kvittot' : 'Betalning av fakturan i Bok', why: m.why ?? '', sure: !!m.sure };
      } else if (m?.kind === 'customer_payment' && m.invoiceNumber) {
        proposal = { action: 'customer_payment', invoiceNumber: m.invoiceNumber, label: `Inbetalning på kundfaktura ${m.invoiceNumber}`, why: m.why ?? '', sure: !!m.sure };
      } else if (!b.card_id) {
        const l = suggestFromHistory(`${b.text} ${b.reference ?? ''}`, amountOre, hist, client.bank_account);
        if (l) proposal = { action: 'book', account: l.account, vatRate: l.vatRate, label: `Bokför på ${acct(l.account)}${l.vatRate ? `, moms ${l.vatRate} %` : ''}`,
          why: `${l.sure ? 'Brukar bokföras så' : 'Bokfördes så senast'}: ${l.count} av ${l.total} liknande, senast ${l.examples[0]!.date} (${l.examples[0]!.voucher})`, sure: l.sure };
      }
      return { kind: 'bank' as const, id: b.id, version: b.version, date: b.date, amountOre, text: b.text, reference: b.reference, status: b.status,
        card: b.card_name, question: b.question, answer: b.answer, note: b.note, proposal, receiptMissing: amountOre < 0 && !proposal };
    });

    const invoices = (await tx.query(
      `SELECT i.id, i.kind, i.supplier_name, i.invoice_no, to_char(i.invoice_date,'YYYY-MM-DD') AS date, i.total_ore, i.status, i.version,
              p.id AS proposal_id, p.lines, p.reasons, p.outcome
       FROM invoices i LEFT JOIN LATERAL (SELECT * FROM proposals WHERE invoice_id = i.id ORDER BY created_at DESC LIMIT 1) p ON true
       WHERE i.status IN ('awaiting_review','blocked','awaiting_customer') ORDER BY i.invoice_date`)).rows.map((i) => {
      const cost = (i.lines as Array<{ account: number; debitOre: number }> | null)?.filter((l) => l.debitOre > 0 && !(l.account >= 2610 && l.account <= 2649))
        .sort((a, b) => b.debitOre - a.debitOre)[0];
      return { kind: 'invoice' as const, id: i.id, version: i.version, date: i.date, amountOre: Number(i.total_ore), status: i.status, proposalId: i.proposal_id,
        title: `${i.kind === 'receipt' ? 'Kvitto' : i.kind === 'credit_note' ? 'Kreditfaktura' : 'Faktura'} ${[i.supplier_name, i.kind === 'receipt' ? '' : i.invoice_no].filter(Boolean).join(' ')}`.trim(),
        proposal: cost ? `Bokför på ${acct(cost.account)}` : null, reasons: i.reasons ?? [], blocked: i.status === 'blocked' };
    });
    const documents = (await tx.query(
      `SELECT id, filename, extraction_note, received_at FROM documents WHERE extraction_status IN ('needs_human','failed') ORDER BY received_at`)).rows
      .map((d) => ({ kind: 'document' as const, id: d.id, title: d.filename, note: d.extraction_note, date: String(d.received_at.toISOString?.() ?? d.received_at).slice(0, 10) }));

    // Det månadens kontroller hittar och som inte redan är en rad ovan.
    const period = defaultClosePeriod(today);
    const review = monthCloseReview(await loadMonthCloseInput(tx, clientId, period, today));
    const covered = new Set(['B2', 'B3', 'W1', 'U1']);
    const checks = review.findings.filter((f) => (f.level === 'block' || f.level === 'explain') && !covered.has(f.check))
      .map((f) => ({ kind: 'check' as const, key: f.key, level: f.level, title: f.title, detail: f.detail ?? null, action: f.action ?? null, amountOre: f.amountOre ?? null, period }));

    const count = writes.length + bank.length + invoices.length + documents.length + checks.length;
    return { client: { id: client.id, name: client.name }, period, periodLabel: review.label, ready: review.ready, count,
      writes, bank, invoices, documents, checks };
  });
}

/** Månaderna i år hittills, grön eller röd. */
export async function monthsFor(db: Db, clientId: string, today = new Date().toISOString().slice(0, 10)) {
  const y = Number(today.slice(0, 4)), mth = Number(today.slice(5, 7));
  const periods = Array.from({ length: mth }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`).reverse();
  return withClients(db, [clientId], async (tx) => {
    const out = [];
    for (const p of periods) {
      const r = monthCloseReview(await loadMonthCloseInput(tx, clientId, p, today));
      out.push({ period: p, label: r.label, ready: r.ready, blocking: r.blocking, toExplain: r.toExplain, current: p === today.slice(0, 7),
        top: r.findings.filter((f) => f.level === 'block').slice(0, 3).map((f) => f.title) });
    }
    return { months: out };
  });
}
