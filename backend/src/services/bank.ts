/**
 * Banken: import av kontoutdrag, matchning mot fakturor och kvitton, frågor om saknade
 * kvitton, bokning enligt bankregler och konsultens beslut om resten.
 */
import { createHash } from 'node:crypto';
import {
  bankLines, cardPaymentLines, fingerprints, ledgerBankEntries, LEDGER_MATCH_DAYS, matchBankLine, matchLedgerRows, nameTokens, parseStatement,
  type BankLine, type BankMatch, type BankRule, type CardPaymentMade, type OpenCardReceipt, type OpenPayable,
} from '../domain/bank.js';
import type { VoucherLine } from '../domain/types.js';
import { assertBalanced } from '../domain/voucher.js';
import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import type { IntentPayload } from '../outbox/worker.js';
import type { OpenReceivable } from '../domain/bank.js';
import type { LedgerPayable } from '../ledger/port.js';
import { assertCard, cardLabel } from './cards.js';
import { ConflictError, NotAllowedError, newMarker } from './invoices.js';
import { SOLO_MIN_HISTORY } from './rules.js';

type Actor = { id: string; name: string };
const kr = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/* ---------- Import ---------- */

/** Läser in ett kontoutdrag: företagskontots, eller ett kreditkorts när cardId anges. */
export async function importStatement(db: Db, user: Actor, clientId: string, f: { filename: string; bytes: Buffer }, opts: { lockedThrough?: string | null; today?: string; cardId?: string | null; receivables?: OpenReceivable[]; payables?: LedgerPayable[] | null } = {}) {
  let parsed;
  try {
    parsed = parseStatement(f.bytes);
  } catch (e) {
    throw new NotAllowedError((e as Error).message);
  }
  if (parsed.lines.length === 0) throw new NotAllowedError('Filen innehåller inga bokförda transaktioner');
  // Kortets rader får egna fingeravtryck: samma köp kan stå på både kortets och bankens utdrag.
  const fps = fingerprints(parsed.lines).map((fp) => (opts.cardId ? `kort:${opts.cardId}:${fp}` : fp));
  const sha256 = createHash('sha256').update(f.bytes).digest('hex');
  const result = await withClients(db, [clientId], async (tx) => {
    const card = await assertCard(tx, opts.cardId, { credit: true });
    const imp = (await tx.query(
      `INSERT INTO bank_imports (client_id, filename, format, sha256, rows_total, rows_new, rows_skipped, imported_by, card_id, period_from, period_to)
       VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,$9,$10) RETURNING id`,
      [clientId, f.filename, parsed.format, sha256, parsed.lines.length, parsed.skipped.length, user.name, card?.id ?? null, parsed.period?.from ?? null, parsed.period?.to ?? null],
    )).rows[0].id as string;
    let added = 0;
    for (let i = 0; i < parsed.lines.length; i++) {
      const l = parsed.lines[i]!;
      const r = await tx.query(
        `INSERT INTO bank_transactions (client_id, import_id, fingerprint, booking_date, amount_ore, text, reference, card_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (client_id, fingerprint) DO NOTHING`,
        [clientId, imp, fps[i], l.date, l.amountOre, l.text.slice(0, 500), l.reference?.slice(0, 140) ?? null, card?.id ?? null],
      );
      added += r.rowCount ?? 0;
    }
    await tx.query('UPDATE bank_imports SET rows_new = $2 WHERE id = $1', [imp, added]);
    for (const b of [...(parsed.opening ? [parsed.opening] : []), ...parsed.balances]) {
      await tx.query(
        `INSERT INTO bank_balances (client_id, card_id, balance_date, balance_ore, import_id) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (client_id, coalesce(card_id, '00000000-0000-0000-0000-000000000000'::uuid), balance_date)
         DO UPDATE SET balance_ore = EXCLUDED.balance_ore, import_id = EXCLUDED.import_id, created_at = now()`,
        [clientId, card?.id ?? null, b.date, b.balanceOre, imp]);
    }
    await audit(tx, { clientId, actor: user.name, entity: 'bank_import', entityId: imp, action: 'imported', data: { cardId: card?.id ?? null, filename: f.filename, format: parsed.format, total: parsed.lines.length, added, skipped: parsed.skipped.length } });
    return { importId: imp, format: parsed.format, balances: parsed.balances.length, total: parsed.lines.length, added, duplicates: parsed.lines.length - added, skipped: parsed.skipped };
  });
  const matched = await reconcileBank(db, clientId, 'bankmatchning', opts);
  return { ...result, matched };
}

/* ---------- Matchning ---------- */

export interface ReconcileSummary { payments: number; receipts: number; rules: number; cardPayments: number; questions: number; review: number; customerPayments: number; inLedger: number }

/**
 * Går igenom öppna bankrader och gör det som går utan människa. Körs efter import och
 * regelbundet, så att ett kvitto som kommer in senare kopplas till sin bankrad.
 * Rader som en människa har avgjort rörs inte.
 */
export async function reconcileBank(db: Db, clientId: string, actor: string, opts: { lockedThrough?: string | null; today?: string; receivables?: OpenReceivable[]; payables?: LedgerPayable[] | null } = {}): Promise<ReconcileSummary> {
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const sum: ReconcileSummary = { payments: 0, receipts: 0, rules: 0, cardPayments: 0, questions: 0, review: 0, customerPayments: 0, inLedger: 0 };
  await withClients(db, [clientId], async (tx) => {
    const client = (await tx.query('SELECT * FROM clients WHERE id = $1', [clientId])).rows[0];
    if (!client) return;
    const cards = new Map<string, Record<string, any>>((await tx.query('SELECT * FROM cards')).rows.map((k) => [k.id, k]));
    // Ett kvitto syns som en egen rad på företagskontots utdrag bara om kortet dras från det kontot.
    // Kvitton på ett kreditkort syns i stället på kortets utdrag.
    const onBank = (cardId: string | null) => {
      if (!cardId) return client.company_card_account === client.bank_account;
      const k = cards.get(cardId);
      return k?.kind === 'debit' && k.account === client.bank_account;
    };

    // Kvitton som avvisats efter matchningen: släpp bankraden igen.
    await tx.query(
      `UPDATE bank_transactions b SET status = 'unmatched', invoice_id = NULL, match = NULL, version = b.version + 1
       FROM invoices i WHERE i.id = b.invoice_id AND b.status = 'matched' AND b.decided_by IS NULL AND i.status IN ('rejected','duplicate')`,
    );

    let rows = (await tx.query(
      `SELECT id, to_char(booking_date,'YYYY-MM-DD') AS date, amount_ore, text, reference, status, match, card_id,
              EXISTS (SELECT 1 FROM questions q WHERE q.bank_transaction_id = b.id) AS asked
       FROM bank_transactions b
       WHERE status IN ('unmatched','awaiting_customer','awaiting_review') AND decided_by IS NULL
       ORDER BY card_id IS NOT NULL, booking_date, created_at FOR UPDATE SKIP LOCKED`,
    )).rows;
    if (rows.length === 0) return;
    // Rader som redan är bokförda i Fortnox ska inte bokas igen. De paras med verifikationer på bankkontot först.
    const inLedger = await pairWithLedger(tx, clientId, client.bank_account, actor, rows.filter((x) => !x.card_id));
    sum.inLedger = inLedger.size;
    rows = rows.filter((x) => !inLedger.has(x.id));
    if (rows.length === 0) return;

    const payables: Array<OpenPayable & { ledgerRef: string }> = (await tx.query(
      `SELECT i.id, i.supplier_name, i.invoice_no, i.ocr, i.total_ore, to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date,
              to_char(i.due_date,'YYYY-MM-DD') AS due_date, bi.ledger_ref->>'givenNumber' AS ledger_ref
       FROM invoices i JOIN booking_intents bi ON bi.invoice_id = i.id AND bi.state = 'booked' AND bi.kind = 'supplier_invoice'
       WHERE i.kind = 'invoice' AND i.status = 'booked'
         AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.invoice_id = i.id)`,
    )).rows.map((r) => ({
      invoiceId: r.id, supplierName: r.supplier_name, invoiceNo: r.invoice_no, ocr: r.ocr, totalOre: Number(r.total_ore),
      invoiceDate: r.invoice_date, dueDate: r.due_date, ledgerRef: r.ledger_ref,
    }));
    if (opts.payables) {
      // Fortnox lista över obetalda är färsk: en faktura som redan betalats där (t.ex. via Fortnox egen
      // bankkoppling) matchas inte igen. Fakturor som registrerats direkt i Fortnox läggs till.
      const unpaid = new Set(opts.payables.map((x) => x.givenNumber));
      for (let k = payables.length - 1; k >= 0; k--) if (!unpaid.has(payables[k]!.ledgerRef)) payables.splice(k, 1);
      const own = new Set(payables.map((x) => x.ledgerRef));
      for (const x of await ledgerPayablesAfterPending(tx, opts.payables)) {
        if (own.has(x.givenNumber)) continue;
        payables.push({ invoiceId: `fx:${x.givenNumber}`, supplierName: x.supplierName, invoiceNo: x.invoiceNo, ocr: x.ocr, totalOre: x.balanceOre, invoiceDate: x.date, dueDate: x.dueDate, ledgerRef: x.givenNumber });
      }
    }
    const receipts: Array<OpenCardReceipt & { cardId: string | null }> = (await tx.query(
      `SELECT i.id, i.supplier_name, i.total_ore, to_char(i.invoice_date,'YYYY-MM-DD') AS date, i.card_id
       FROM invoices i WHERE i.kind = 'receipt' AND i.paid_with = 'company_card' AND i.status NOT IN ('rejected','duplicate')
         AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.invoice_id = i.id)`,
    )).rows.map((r) => ({ invoiceId: r.id, supplierName: r.supplier_name, totalOre: Number(r.total_ore), date: r.date, cardId: r.card_id }));
    const cardsToPay = [...cards.values()].filter((k) => k.kind === 'credit' && k.active && k.payment_pattern)
      .map((k) => ({ cardId: k.id as string, pattern: k.payment_pattern as string }));
    // Betalningar till ett kort från företagskontot. Läses när kortets rader står på tur,
    // efter att företagskontots rader i samma körning har bokats.
    const paymentsMade = new Map<string, CardPaymentMade[]>();
    const paymentsTo = async (cardId: string) => {
      if (!paymentsMade.has(cardId)) {
        paymentsMade.set(cardId, (await tx.query(
          `SELECT b.id, b.amount_ore, to_char(b.booking_date,'YYYY-MM-DD') AS date
           FROM bank_transactions b JOIN booking_intents bi ON bi.bank_transaction_id = b.id AND bi.state <> 'failed'
           WHERE b.card_id IS NULL AND b.amount_ore < 0
             AND jsonb_path_exists(bi.payload, '$.voucher.lines[*] ? (@.account == $acct && @.debitOre > 0)', jsonb_build_object('acct', $1::int))
             AND NOT EXISTS (SELECT 1 FROM bank_transactions x WHERE x.card_id = $2 AND x.status = 'matched' AND x.match->>'bankTransactionId' = b.id::text)`,
          [cards.get(cardId)!.account, cardId],
        )).rows.map((r) => ({ bankTransactionId: r.id, amountOre: -Number(r.amount_ore), date: r.date })));
      }
      return paymentsMade.get(cardId)!;
    };
    const rules: BankRule[] = (await tx.query(`SELECT * FROM bank_rules WHERE mode <> 'paused'`)).rows.map((r) => ({
      id: r.id, pattern: r.pattern, direction: r.direction, account: r.account, vatRate: Number(r.vat_rate), mode: r.mode, approved: r.approved_by != null,
    }));
    const rulesById = new Map(rules.map((r) => [r.id, r]));
    const receivables = await openReceivablesAfterPending(tx, opts.receivables ?? []);

    for (const row of rows) {
      const line: BankLine = { date: row.date, amountOre: Number(row.amount_ore), text: row.text, reference: row.reference ?? undefined };
      const card = row.card_id ? cards.get(row.card_id) : undefined;
      // Kontot pengarna gick från: företagskontot, eller kortets skuldkonto för en rad på kortets utdrag.
      const sourceAccount: number = card ? card.account : client.bank_account;
      const m = matchBankLine(line, card
        ? { payables: [], receipts: receipts.filter((r) => r.cardId === card.id), rules, cardId: card.id, cardPaymentsMade: await paymentsTo(card.id) }
        : { payables, receipts: receipts.filter((r) => onBank(r.cardId)), rules, cardsToPay, receivables });
      const set = (status: string, extra: { invoiceId?: string; ruleId?: string } = {}) => tx.query(
        `UPDATE bank_transactions SET status = $2, match = $3, invoice_id = coalesce($4, invoice_id), bank_rule_id = coalesce($5, bank_rule_id), version = version + 1
         WHERE id = $1 AND (status <> $2 OR match IS DISTINCT FROM $3::jsonb OR $4::uuid IS NOT NULL)`,
        [row.id, status, JSON.stringify(m), extra.invoiceId ?? null, extra.ruleId ?? null],
      );
      const locked = !!opts.lockedThrough && line.date <= opts.lockedThrough;

      if (m.kind === 'supplier_payment' && m.sure && !locked) {
        const p = payables.find((x) => x.invoiceId === m.invoiceId)!;
        payables.splice(payables.indexOf(p), 1);
        await set('planned', isLedgerOnly(p.invoiceId) ? {} : { invoiceId: p.invoiceId });
        await planPayment(tx, clientId, row.id, p, line, client.bank_account, null);
        await closeQuestion(tx, clientId, row.id, 'Betalningen hörde till en faktura som redan var bokförd.', null);
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'matched_payment', data: { invoiceId: p.invoiceId, why: m.why } });
        sum.payments++;
        continue;
      }
      if (m.kind === 'customer_payment' && m.sure && !card && !locked) {
        const r = receivables.find((x) => x.number === m.invoiceNumber)!;
        receivables.splice(receivables.indexOf(r), 1);
        await set('planned');
        await planCustomerPayment(tx, clientId, row.id, r.number, line, client.bank_account, null);
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'matched_customer_payment', data: { invoiceNumber: r.number, why: m.why } });
        sum.customerPayments++;
        continue;
      }
      if (m.kind === 'receipt' && m.sure) {
        const r = receipts.find((x) => x.invoiceId === m.invoiceId)!;
        receipts.splice(receipts.indexOf(r), 1);
        await set('matched', { invoiceId: r.invoiceId });
        const doc = (await tx.query('SELECT document_id FROM invoices WHERE id = $1', [r.invoiceId])).rows[0]?.document_id ?? null;
        await closeQuestion(tx, clientId, row.id, 'Kvittot kom in och är kopplat till köpet.', doc);
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'matched_receipt', data: { invoiceId: r.invoiceId, why: m.why } });
        sum.receipts++;
        continue;
      }
      if (m.kind === 'rule' && m.sure && !locked && Math.abs(line.amountOre) <= Number(client.auto_limit_ore)) {
        const rule = rulesById.get(m.ruleId)!;
        await set('planned', { ruleId: rule.id });
        await planVoucher(tx, clientId, row.id, line, bankLines(line.amountOre, sourceAccount, rule.account, rule.vatRate), client.receipt_series, `${card ? cardLabel(card) : 'Bank'}: ${line.text}`, null);
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'booked_by_rule', data: { ruleId: rule.id, pattern: rule.pattern, account: rule.account } });
        sum.rules++;
        continue;
      }
      // Kortfakturan betalas från företagskontot: skulden på kortet flyttas till banken. Ingen
      // kostnad och ingen moms, och kortet är upplagt av en människa, så beloppsgränsen gäller inte.
      if (m.kind === 'card_payment' && m.sure && !card && !locked) {
        const k = cards.get(m.cardId)!;
        await set('planned');
        await planVoucher(tx, clientId, row.id, line, cardPaymentLines(line.amountOre, client.bank_account, k.account), client.receipt_series, `Betalning ${cardLabel(k)}`, null);
        await closeQuestion(tx, clientId, row.id, 'Det var betalningen av kortfakturan.', null);
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'card_payment', data: { cardId: k.id, why: m.why } });
        sum.cardPayments++;
        continue;
      }
      // Inbetalningen på kortets utdrag: bokförd redan från företagskontot.
      if (m.kind === 'card_payment' && m.sure && card && m.bankTransactionId) {
        const list = paymentsMade.get(card.id)!;
        list.splice(list.findIndex((p) => p.bankTransactionId === m.bankTransactionId), 1);
        await set('matched');
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'matched_card_payment', data: { bankTransactionId: m.bankTransactionId } });
        sum.cardPayments++;
        continue;
      }
      // Kortköp utan kvitto: vänta några dagar, fråga sedan kunden. En gång.
      const waited = daysBetween(line.date, today) >= Number(client.missing_receipt_days);
      if (m.kind === 'none' && line.amountOre < 0 && !row.asked && !m.why.startsWith('Flera')) {
        if (!waited) {
          await set('unmatched');
          continue;
        }
        await tx.query(
          'INSERT INTO questions (client_id, bank_transaction_id, text, asked_by) VALUES ($1,$2,$3,$4)',
          [clientId, row.id, missingReceiptText(line, card ? cardLabel(card) : undefined), 'Bok, automatiskt'],
        );
        await set('awaiting_customer');
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'asked_for_receipt' });
        sum.questions++;
        continue;
      }
      if (row.status === 'awaiting_customer' && m.kind === 'none') continue;
      if (row.status !== 'awaiting_review') sum.review++;
      await set('awaiting_review');
    }
  });
  return sum;
}

/**
 * Bankrader som redan är bokförda i Fortnox: samma belopp på bankkontot i Boks kopia, högst tre dagar ifrån.
 * Avgjorda rader tar sina verifikationer först. Parade rader får status in_ledger och bokas inte av Bok.
 */
async function pairWithLedger(tx: Tx, clientId: string, bankAccount: number, actor: string, open: Array<{ id: string; date: string }>): Promise<Set<string>> {
  const done = new Set<string>();
  if (!open.length) return done;
  const dates = open.map((x) => x.date).sort();
  const from = addDays(dates[0]!, -LEDGER_MATCH_DAYS), to = addDays(dates.at(-1)!, LEDGER_MATCH_DAYS);
  const entries = ledgerBankEntries((await tx.query(
    `SELECT v.external_id AS voucher, to_char(v.voucher_date,'YYYY-MM-DD') AS date, r.account, r.debit_ore, r.credit_ore
     FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id WHERE r.account = $1 AND v.voucher_date BETWEEN $2 AND $3`,
    [bankAccount, from, to])).rows.map((x) => ({ voucher: x.voucher, date: x.date, account: x.account, debitOre: Number(x.debit_ore), creditOre: Number(x.credit_ore) })), bankAccount);
  if (!entries.length) return done;
  const all = (await tx.query(
    `SELECT id, to_char(booking_date,'YYYY-MM-DD') AS date, amount_ore, status, decided_by, ledger_voucher FROM bank_transactions
     WHERE card_id IS NULL AND status <> 'ignored' AND booking_date BETWEEN $1 AND $2`, [addDays(from, -LEDGER_MATCH_DAYS), addDays(to, LEDGER_MATCH_DAYS)])).rows;
  const openIds = new Set(open.map((x) => x.id));
  const pairs = matchLedgerRows(all.map((x) => ({ id: x.id, date: x.date, amountOre: Number(x.amount_ore), voucher: x.ledger_voucher,
    resolved: !openIds.has(x.id) })), entries);
  for (const [id, e] of pairs) {
    if (!openIds.has(id)) continue;
    const m = { kind: 'ledger', voucher: e.voucher, why: `Bokförd i Fortnox: verifikation ${e.voucher} den ${e.date}` };
    await tx.query(`UPDATE bank_transactions SET status = 'in_ledger', ledger_voucher = $2, match = $3, version = version + 1 WHERE id = $1`, [id, e.voucher, JSON.stringify(m)]);
    await closeQuestion(tx, clientId, id, `Köpet är redan bokfört i Fortnox (verifikation ${e.voucher}).`, null);
    await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: id, action: 'in_ledger', data: { voucher: e.voucher, date: e.date } });
    done.add(id);
  }
  return done;
}
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const fmtDate = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('sv-SE', { day: 'numeric', month: 'long', timeZone: 'UTC' });

export function missingReceiptText(l: BankLine, card?: string) {
  return `Vi hittar inget kvitto för ${kr.format(-l.amountOre / 100)} kr den ${fmtDate(l.date)} (${card ? `${card}: ` : ''}${l.text}). Fota kvittot eller ladda upp det här. Var köpet privat, skriv det, så bokför vi det som en skuld till företaget.`;
}

async function closeQuestion(tx: Tx, clientId: string, bankTxId: string, answer: string, documentId: string | null) {
  const r = await tx.query(
    `UPDATE questions SET answer = $2, answer_document_id = $3, answered_at = now() WHERE bank_transaction_id = $1 AND answered_at IS NULL RETURNING id`,
    [bankTxId, answer, documentId],
  );
  for (const q of r.rows) await audit(tx, { clientId, actor: 'bankmatchning', entity: 'question', entityId: q.id, action: 'closed', data: { answer } });
}

/** Faktura som bara finns i Fortnox, inte i Bok. Id:t är då fx:<GivenNumber>. */
const isLedgerOnly = (invoiceId: string) => invoiceId.startsWith('fx:');

/**
 * Obetalda, bokförda leverantörsfakturor i SEK med det som återstår efter betalningar som Bok planerat
 * men som ännu inte är registrerade i Fortnox.
 */
async function ledgerPayablesAfterPending(tx: Tx, open: LedgerPayable[]) {
  if (!open.length) return [];
  const pending = (await tx.query(
    `SELECT payload->'supplierPayment'->>'invoiceRef' AS n, sum((payload->'supplierPayment'->>'amountOre')::bigint)::bigint AS s
     FROM booking_intents WHERE kind = 'supplier_payment' AND state NOT IN ('booked','failed') GROUP BY 1`)).rows;
  const left = new Map(pending.map((r) => [r.n as string, Number(r.s)]));
  return open.filter((x) => x.booked && x.currency === 'SEK')
    .map((x) => ({ ...x, balanceOre: x.balanceOre - (left.get(x.givenNumber) ?? 0) })).filter((x) => x.balanceOre > 0);
}

async function planPayment(tx: Tx, clientId: string, bankTxId: string, p: OpenPayable & { ledgerRef: string }, l: BankLine, bankAccount: number, approvedBy: string | null) {
  const payload: IntentPayload = {
    supplierPayment: { invoiceId: isLedgerOnly(p.invoiceId) ? null : p.invoiceId, invoiceRef: p.ledgerRef, amountOre: -l.amountOre, paymentDate: l.date, bankAccount },
  };
  return insertIntent(tx, clientId, bankTxId, 'supplier_payment', payload, approvedBy);
}

/**
 * Kundfakturor med det som återstår efter inbetalningar som Bok planerat men som ännu inte
 * är bokförda i Fortnox. Fakturor som är helt betalda på det sättet tas bort.
 */
async function openReceivablesAfterPending(tx: Tx, open: OpenReceivable[]) {
  if (!open.length) return [];
  const pending = (await tx.query(
    `SELECT payload->'customerPayment'->>'invoiceNumber' AS n, sum((payload->'customerPayment'->>'amountOre')::bigint)::bigint AS s
     FROM booking_intents WHERE kind = 'customer_payment' AND state NOT IN ('booked','failed') GROUP BY 1`)).rows;
  const left = new Map(pending.map((r) => [r.n as string, Number(r.s)]));
  return open.map((r) => ({ ...r, balanceOre: r.balanceOre - (left.get(r.number) ?? 0) })).filter((r) => r.balanceOre > 0);
}

async function planCustomerPayment(tx: Tx, clientId: string, bankTxId: string, invoiceNumber: string, l: BankLine, bankAccount: number, approvedBy: string | null) {
  const payload: IntentPayload = { customerPayment: { invoiceNumber, amountOre: l.amountOre, paymentDate: l.date, bankAccount } };
  return insertIntent(tx, clientId, bankTxId, 'customer_payment', payload, approvedBy);
}

async function planVoucher(tx: Tx, clientId: string, bankTxId: string, l: BankLine, lines: VoucherLine[], series: string, description: string, approvedBy: string | null) {
  assertBalanced(lines);
  const payload: IntentPayload = { voucher: { series, transactionDate: l.date, description: description.slice(0, 200), lines } };
  return insertIntent(tx, clientId, bankTxId, 'voucher', payload, approvedBy);
}

async function insertIntent(tx: Tx, clientId: string, bankTxId: string, kind: 'voucher' | 'supplier_payment' | 'customer_payment', payload: IntentPayload, approvedBy: string | null) {
  const marker = newMarker();
  try {
    const r = await tx.query(
      `INSERT INTO booking_intents (client_id, bank_transaction_id, marker, kind, payload, approved_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [clientId, bankTxId, marker, kind, JSON.stringify(payload), approvedBy],
    );
    await audit(tx, { clientId, actor: approvedBy ?? 'bankmatchning', entity: 'booking_intent', entityId: r.rows[0].id, action: 'planned', data: { marker, bankTransactionId: bankTxId } });
    return r.rows[0].id as string;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new ConflictError('Bankraden har redan en aktiv bokning');
    throw e;
  }
}

/* ---------- Konsultens beslut ---------- */

export type BankDecision =
  | { action: 'book'; account: number; vatRate: number; note?: string }
  | { action: 'match'; invoiceId: string }
  | { action: 'customer_payment'; invoiceNumber: string }
  | { action: 'ledger_payment'; givenNumber: string }
  | { action: 'ignore'; note: string };

export async function decideBankTransaction(db: Db, user: Actor, clientId: string, id: string, expectedVersion: number, d: BankDecision, opts: { lockedThrough?: string | null; receivables?: OpenReceivable[]; payables?: LedgerPayable[] | null } = {}) {
  return withClients(db, [clientId], async (tx) => {
    const row = (await tx.query(
      `SELECT *, to_char(booking_date,'YYYY-MM-DD') AS date FROM bank_transactions WHERE id = $1 FOR UPDATE`, [id],
    )).rows[0];
    if (!row) throw new NotAllowedError('Bankraden finns inte');
    if (row.version !== expectedVersion) throw new ConflictError('Bankraden har ändrats av någon annan. Ladda om.');
    if (!['unmatched', 'awaiting_customer', 'awaiting_review'].includes(row.status)) throw new ConflictError('Bankraden är redan avgjord');
    const line: BankLine = { date: row.date, amountOre: Number(row.amount_ore), text: row.text, reference: row.reference ?? undefined };
    const client = (await tx.query('SELECT * FROM clients WHERE id = $1', [clientId])).rows[0];
    const card = row.card_id ? (await tx.query('SELECT * FROM cards WHERE id = $1', [row.card_id])).rows[0] : undefined;
    const sourceAccount: number = card ? card.account : client.bank_account;
    if (d.action !== 'ignore' && opts.lockedThrough && line.date <= opts.lockedThrough) {
      throw new NotAllowedError(`Perioden är låst till och med ${opts.lockedThrough}. Bankraden kan inte bokföras där.`);
    }
    const done = (status: string, extra: { invoiceId?: string; note?: string } = {}) => tx.query(
      `UPDATE bank_transactions SET status = $2, decided_by = $3, invoice_id = coalesce($4, invoice_id), note = coalesce($5, note), version = version + 1 WHERE id = $1`,
      [id, status, user.id, extra.invoiceId ?? null, extra.note ?? null],
    );
    if (d.action === 'ignore') {
      await done('ignored', { note: d.note });
    } else if (d.action === 'book') {
      let lines: VoucherLine[];
      try {
        lines = bankLines(line.amountOre, sourceAccount, d.account, d.vatRate);
      } catch (e) {
        throw new NotAllowedError((e as Error).message);
      }
      await done('planned', { note: d.note });
      await planVoucher(tx, clientId, id, line, lines, client.receipt_series, `${card ? cardLabel(card) : 'Bank'}: ${line.text}`, user.id);
    } else if (d.action === 'customer_payment') {
      if (card || line.amountOre <= 0) throw new NotAllowedError('Bara en inbetalning till företagskontot kan kopplas till en kundfaktura');
      const open = await openReceivablesAfterPending(tx, opts.receivables ?? []);
      const inv = open.find((r) => r.number === d.invoiceNumber);
      if (!inv) throw new NotAllowedError(`Faktura ${d.invoiceNumber} är inte obetald i Fortnox`);
      if (line.amountOre > inv.balanceOre) throw new NotAllowedError(`Inbetalningen är större än det som återstår på faktura ${inv.number} (${kr.format(inv.balanceOre / 100)} kr). Bokför överskottet för sig.`);
      await done('planned');
      await tx.query('UPDATE bank_transactions SET match = $2 WHERE id = $1', [id, JSON.stringify({ kind: 'customer_payment', invoiceNumber: inv.number, sure: true, why: `Faktura ${inv.number}, ${inv.customer}` })]);
      await planCustomerPayment(tx, clientId, id, inv.number, line, sourceAccount, user.id);
    } else if (d.action === 'ledger_payment') {
      // Betalning av en leverantörsfaktura som registrerats direkt i Fortnox.
      if (card || line.amountOre >= 0) throw new NotAllowedError('Bara en utbetalning från företagskontot kan kopplas till en leverantörsfaktura i Fortnox');
      const open = await ledgerPayablesAfterPending(tx, opts.payables ?? []);
      const inv = open.find((x) => x.givenNumber === d.givenNumber);
      if (!inv) throw new NotAllowedError(`Leverantörsfaktura ${d.givenNumber} är inte obetald och bokförd i Fortnox`);
      if (-line.amountOre > inv.balanceOre) throw new NotAllowedError(`Betalningen är större än det som återstår på fakturan (${kr.format(inv.balanceOre / 100)} kr). Bokför skillnaden för sig.`);
      await done('planned');
      await tx.query('UPDATE bank_transactions SET match = $2 WHERE id = $1', [id, JSON.stringify({ kind: 'supplier_payment', invoiceId: `fx:${inv.givenNumber}`, sure: true, why: `${inv.supplierName} faktura ${inv.invoiceNo}, registrerad i Fortnox` })]);
      await planPayment(tx, clientId, id, { invoiceId: `fx:${inv.givenNumber}`, supplierName: inv.supplierName, invoiceNo: inv.invoiceNo, totalOre: inv.balanceOre, invoiceDate: inv.date, ledgerRef: inv.givenNumber }, line, sourceAccount, user.id);
    } else {
      const inv = (await tx.query(
        `SELECT i.*, to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date, bi.ledger_ref->>'givenNumber' AS ledger_ref
         FROM invoices i LEFT JOIN booking_intents bi ON bi.invoice_id = i.id AND bi.state = 'booked' AND bi.kind = 'supplier_invoice'
         WHERE i.id = $1`, [d.invoiceId],
      )).rows[0];
      if (!inv) throw new NotAllowedError('Fakturan eller kvittot finns inte');
      if (Number(inv.total_ore) !== -line.amountOre) throw new NotAllowedError('Beloppen stämmer inte. Bokför skillnaden för sig eller välj ett annat underlag.');
      if ((await tx.query('SELECT 1 FROM bank_transactions WHERE invoice_id = $1', [inv.id])).rowCount) throw new ConflictError('Underlaget är redan kopplat till en annan bankrad');
      if (inv.kind === 'receipt') {
        if (inv.paid_with !== 'company_card') throw new NotAllowedError('Kvittot är bokfört som utlägg. Ändra betalsättet först.');
        if ((inv.card_id ?? null) !== (row.card_id ?? null)) {
          throw new NotAllowedError(row.card_id ? `Kvittot är bokfört på ett annat kort än ${cardLabel(card!)}. Ändra kortet på kvittot först.` : 'Kvittot är bokfört på ett annat kort. Ändra kortet på kvittot först.');
        }
        await done('matched', { invoiceId: inv.id });
        await closeQuestion(tx, clientId, id, 'Kvittot är kopplat till köpet.', inv.document_id);
      } else {
        if (inv.kind !== 'invoice' || inv.status !== 'booked' || !inv.ledger_ref) throw new NotAllowedError('Fakturan måste vara bokförd innan betalningen kan kopplas');
        await done('planned', { invoiceId: inv.id });
        await planPayment(tx, clientId, id, {
          invoiceId: inv.id, supplierName: inv.supplier_name, invoiceNo: inv.invoice_no, totalOre: Number(inv.total_ore), invoiceDate: inv.invoice_date, ledgerRef: inv.ledger_ref,
        }, line, sourceAccount, user.id);
      }
    }
    await audit(tx, { clientId, actor: user.name, entity: 'bank_transaction', entityId: id, action: `decided:${d.action}`, data: d });
    return { ok: true };
  });
}

/* ---------- Bankregler ---------- */

/** Förslag på mönster för en regel: första ordet i banktexten som inte är ett nummer eller fyllnad. */
export function suggestPattern(text: string): string {
  return nameTokens(text)[0] ?? text.trim().slice(0, 20);
}

export async function proposeBankRule(db: Db, user: Actor, clientId: string, r: { pattern: string; direction: 'in' | 'out'; account: number; vatRate: number }) {
  const pattern = r.pattern.trim().replace(/\s+/g, ' ');
  if (pattern.length < 3) throw new NotAllowedError('Mönstret måste vara minst tre tecken');
  if (r.direction === 'in' && r.vatRate !== 0) throw new NotAllowedError('En regel för inbetalningar kan inte ha moms');
  return withClients(db, [clientId], async (tx) => {
    try {
      const row = (await tx.query(
        `INSERT INTO bank_rules (client_id, pattern, direction, account, vat_rate, proposed_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [clientId, pattern, r.direction, r.account, r.vatRate, user.id],
      )).rows[0];
      await audit(tx, { clientId, actor: user.name, entity: 'bank_rule', entityId: row.id, action: 'proposed', data: { ...r, pattern } });
      return { id: row.id as string };
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new ConflictError(`Det finns redan en aktiv regel för "${pattern}". Pausa den först.`);
      throw e;
    }
  });
}

/** Bankrader som en människa bokfört på regelns konto och som regeln hade träffat. */
async function manualHistory(tx: Tx, rule: { pattern: string; direction: string; account: number }) {
  const r = await tx.query(
    `SELECT count(*)::int AS n FROM bank_transactions b
     JOIN booking_intents bi ON bi.bank_transaction_id = b.id AND bi.state = 'booked' AND bi.approved_by IS NOT NULL
     WHERE b.decided_by IS NOT NULL AND upper(b.text || ' ' || coalesce(b.reference,'')) LIKE '%' || upper($1) || '%'
       AND (CASE WHEN $2 = 'out' THEN b.amount_ore < 0 ELSE b.amount_ore > 0 END)
       AND jsonb_path_exists(bi.payload, '$.voucher.lines[*] ? (@.account == $acct)', jsonb_build_object('acct', $3::int))`,
    [rule.pattern, rule.direction, rule.account],
  );
  return r.rows[0].n as number;
}

/** Gör regeln automatisk. Samma princip som leverantörsregler: fyra ögon, eller ensamläge med historik. */
export async function approveBankRule(db: Db, user: Actor, clientId: string, id: string) {
  return withClients(db, [clientId], async (tx) => {
    const rule = (await tx.query('SELECT * FROM bank_rules WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!rule) throw new NotAllowedError('Regeln finns inte');
    if (rule.approved_by) throw new ConflictError('Regeln är redan godkänd');
    if (rule.mode === 'paused') throw new NotAllowedError('Regeln är pausad. Föreslå en ny.');
    let self = false;
    if (rule.proposed_by === user.id) {
      const solo = (await tx.query('SELECT solo_mode FROM clients WHERE id = $1', [clientId])).rows[0]?.solo_mode;
      if (!solo) throw new NotAllowedError('Du föreslog regeln. En kollega måste godkänna den.');
      const n = await manualHistory(tx, rule);
      if (n < SOLO_MIN_HISTORY) {
        throw new NotAllowedError(`I ensamläge krävs ${SOLO_MIN_HISTORY} bankrader med "${rule.pattern}" som bokförts för hand på konto ${rule.account}. Nu finns ${n}.`);
      }
      self = true;
    }
    await tx.query(`UPDATE bank_rules SET mode = 'auto', approved_by = $2, approved_at = now(), self_approved = $3 WHERE id = $1`, [id, user.id, self]);
    await audit(tx, { clientId, actor: user.name, entity: 'bank_rule', entityId: id, action: self ? 'self_approved' : 'approved' });
  });
}

export async function pauseBankRule(db: Db, user: Actor, clientId: string, id: string) {
  return withClients(db, [clientId], async (tx) => {
    const r = await tx.query(`UPDATE bank_rules SET mode = 'paused' WHERE id = $1 AND mode <> 'paused' RETURNING id`, [id]);
    if (!r.rowCount) throw new ConflictError('Regeln är redan pausad');
    await audit(tx, { clientId, actor: user.name, entity: 'bank_rule', entityId: id, action: 'paused' });
  });
}

/* ---------- Läsning ---------- */

/** source: 'bank' för företagskontot, ett korts id, eller 'all'. */
export async function bankOverview(db: Db, clientId: string, filter: 'open' | 'all', source = 'all') {
  return withClients(db, [clientId], async (tx) => {
    const src = `($2 = 'all' OR ($2 = 'bank' AND b.card_id IS NULL) OR b.card_id::text = $2)`;
    const tr = (await tx.query(
      `SELECT b.id, to_char(b.booking_date,'YYYY-MM-DD') AS date, b.amount_ore, b.text, b.reference, b.status, b.match, b.note, b.version,
              b.invoice_id, b.card_id, i.kind AS invoice_kind, i.supplier_name, i.invoice_no, r.pattern AS rule_pattern, u.name AS decided_by_name,
              (SELECT state FROM booking_intents bi WHERE bi.bank_transaction_id = b.id ORDER BY created_at DESC LIMIT 1) AS intent_state,
              (SELECT ledger_ref FROM booking_intents bi WHERE bi.bank_transaction_id = b.id ORDER BY created_at DESC LIMIT 1) AS ledger_ref,
              q.text AS question, q.answer, q.answered_at
       FROM bank_transactions b
       LEFT JOIN invoices i ON i.id = b.invoice_id
       LEFT JOIN bank_rules r ON r.id = b.bank_rule_id
       LEFT JOIN users u ON u.id = b.decided_by
       LEFT JOIN LATERAL (SELECT * FROM questions WHERE bank_transaction_id = b.id ORDER BY created_at DESC LIMIT 1) q ON true
       WHERE ($1 = 'all' OR b.status IN ('unmatched','awaiting_customer','awaiting_review')) AND ${src}
       ORDER BY b.booking_date DESC, b.created_at DESC LIMIT 500`,
      [filter, source],
    )).rows.map((r) => ({ ...r, amount_ore: Number(r.amount_ore), suggested_pattern: suggestPattern(r.text) }));
    const counts = (await tx.query(
      `SELECT status, count(*)::int AS n FROM bank_transactions b WHERE ${src.replaceAll('$2', '$1')} GROUP BY status`, [source],
    )).rows.reduce((a: Record<string, number>, r) => ({ ...a, [r.status]: r.n }), {});
    const imports = (await tx.query(
      `SELECT b.id, b.filename, b.format, b.rows_total, b.rows_new, b.rows_skipped, b.imported_by, b.created_at, b.card_id
       FROM bank_imports b WHERE ${src.replaceAll('$2', '$1')} ORDER BY b.created_at DESC LIMIT 10`, [source],
    )).rows;
    // Företagskontot och korten, med öppna rader och kortets saldo enligt bokföringen här.
    const sources = (await tx.query(
      `SELECT NULL::uuid AS id, 'Företagskontot' AS name, NULL AS last4, 'bank' AS kind, NULL::int AS account, NULL AS payment_pattern, true AS active,
              (SELECT count(*)::int FROM bank_transactions WHERE card_id IS NULL AND status IN ('unmatched','awaiting_customer','awaiting_review')) AS open,
              (SELECT count(*)::int FROM bank_transactions WHERE card_id IS NULL) AS total
       UNION ALL
       SELECT k.id, k.name, k.last4, k.kind, k.account, k.payment_pattern, k.active,
              (SELECT count(*)::int FROM bank_transactions WHERE card_id = k.id AND status IN ('unmatched','awaiting_customer','awaiting_review')),
              (SELECT count(*)::int FROM bank_transactions WHERE card_id = k.id)
       FROM cards k WHERE k.kind = 'credit' AND (k.active OR EXISTS (SELECT 1 FROM bank_transactions WHERE card_id = k.id))`,
    )).rows;
    const rules = (await tx.query(
      `SELECT r.*, p.name AS proposed_by_name, a.name AS approved_by_name,
              (SELECT count(*)::int FROM bank_transactions b WHERE b.bank_rule_id = r.id) AS used
       FROM bank_rules r JOIN users p ON p.id = r.proposed_by LEFT JOIN users a ON a.id = r.approved_by
       ORDER BY r.mode = 'paused', r.created_at DESC`,
    )).rows.map((r) => ({ ...r, vat_rate: Number(r.vat_rate) }));
    const client = (await tx.query('SELECT bank_account, missing_receipt_days, solo_mode, company_card_account FROM clients WHERE id = $1', [clientId])).rows[0];
    const balance = await bankBalanceCheck(tx, client.bank_account);
    return { transactions: tr, counts, imports, rules, sources, settings: client, soloMinHistory: SOLO_MIN_HISTORY, balance };
  });
}

/** Öppna fakturor och kvitton med samma belopp, för att koppla en bankrad för hand. */
export async function matchCandidates(db: Db, clientId: string, bankTxId: string, open: OpenReceivable[] = [], ledgerPayables: LedgerPayable[] | null = null) {
  return withClients(db, [clientId], async (tx) => {
    const b = (await tx.query('SELECT amount_ore, card_id FROM bank_transactions WHERE id = $1', [bankTxId])).rows[0];
    if (!b) throw new NotAllowedError('Bankraden finns inte');
    // Inbetalning: obetalda kundfakturor där beloppet ryms, samma belopp först.
    if (Number(b.amount_ore) > 0) {
      if (b.card_id) return [];
      const amount = Number(b.amount_ore);
      return (await openReceivablesAfterPending(tx, open)).filter((r) => r.balanceOre >= amount)
        .sort((x, y) => Number(x.balanceOre !== amount) - Number(y.balanceOre !== amount) || x.dueDate.localeCompare(y.dueDate)).slice(0, 30)
        .map((r) => ({ id: r.number, kind: 'customer_invoice', supplier_name: r.customer, invoice_no: r.number, total_ore: r.balanceOre, invoice_date: r.dueDate, status: 'unpaid' }));
    }
    const client = (await tx.query('SELECT bank_account, company_card_account FROM clients WHERE id = $1', [clientId])).rows[0];
    // Leverantörsfakturor som registrerats direkt i Fortnox och inte finns i Bok. Delbetalning går, samma belopp först.
    const amount = -Number(b.amount_ore);
    const own = new Set((await tx.query(
      "SELECT ledger_ref->>'givenNumber' AS g FROM booking_intents WHERE kind = 'supplier_invoice' AND state = 'booked'")).rows.map((r) => r.g as string));
    const fromLedger = b.card_id ? [] : (await ledgerPayablesAfterPending(tx, ledgerPayables ?? []))
      .filter((x) => !own.has(x.givenNumber) && x.balanceOre >= amount)
      .sort((x, y) => Number(x.balanceOre !== amount) - Number(y.balanceOre !== amount) || x.dueDate.localeCompare(y.dueDate)).slice(0, 20)
      .map((x) => ({ id: `fx:${x.givenNumber}`, kind: 'ledger_invoice', supplier_name: x.supplierName, invoice_no: x.invoiceNo, total_ore: x.balanceOre, invoice_date: x.dueDate, status: 'unpaid' }));
    const inBok = (await tx.query(
      `SELECT i.id, i.kind, i.supplier_name, i.invoice_no, i.total_ore, to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date, i.status, i.paid_with, i.card_id
       FROM invoices i LEFT JOIN cards k ON k.id = i.card_id
       WHERE i.total_ore = $1 AND i.status NOT IN ('rejected','duplicate')
         AND ((i.kind = 'invoice' AND i.status = 'booked') OR (i.kind = 'receipt' AND i.paid_with = 'company_card' AND CASE
               WHEN $3::uuid IS NOT NULL THEN i.card_id = $3
               WHEN i.card_id IS NULL THEN $4::int = $5::int
               ELSE k.kind = 'debit' AND k.account = $5 END))
         AND NOT EXISTS (SELECT 1 FROM bank_transactions x WHERE x.invoice_id = i.id)
       ORDER BY abs(i.invoice_date - (SELECT booking_date FROM bank_transactions WHERE id = $2)) LIMIT 20`,
      [-Number(b.amount_ore), bankTxId, b.card_id, client.company_card_account, client.bank_account],
    )).rows.map((r) => ({ ...r, total_ore: Number(r.total_ore) }));
    return [...inBok, ...fromLedger];
  });
}

export type { BankMatch };

/* ---------- Saldoavstämning ---------- */

/** Saldo på ett konto i Boks kopia av bokföringen vid dagens slut, eller null utan kopia för datumet. */
export async function ledgerBalanceAt(tx: Tx, account: number, date: string): Promise<number | null> {
  const y = (await tx.query(
    `SELECT year_id, from_date FROM ledger_years WHERE from_date <= $1 ORDER BY (to_date >= $1) DESC, from_date DESC LIMIT 1`, [date])).rows[0];
  if (!y) return null;
  const ib = (await tx.query('SELECT ib_ore FROM ledger_accounts WHERE year_id = $1 AND number = $2', [y.year_id, account])).rows[0];
  const mv = (await tx.query(
    `SELECT coalesce(sum(r.debit_ore - r.credit_ore),0)::bigint AS s FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id
     WHERE v.year_id = $1 AND r.account = $2 AND v.voucher_date <= $3`, [y.year_id, account, date])).rows[0].s;
  return Number(ib?.ib_ore ?? 0) + Number(mv);
}

/**
 * Bankens saldo enligt senaste kontoutdraget mot bankkontot i bokföringen samma dag. Det som skiljer
 * förklaras oftast av bankrader som inte är bokförda ännu, eller av att kopian är äldre än bokningarna.
 */
export async function bankBalanceCheck(tx: Tx, bankAccount: number) {
  const b = (await tx.query(
    `SELECT to_char(balance_date,'YYYY-MM-DD') AS d, balance_ore FROM bank_balances WHERE card_id IS NULL ORDER BY balance_date DESC LIMIT 1`)).rows[0];
  if (!b) return null;
  const ledger = await ledgerBalanceAt(tx, bankAccount, b.d);
  const open = (await tx.query(
    `SELECT count(*)::int AS n, coalesce(sum(amount_ore),0)::bigint AS s FROM bank_transactions
     WHERE card_id IS NULL AND booking_date <= $1 AND status IN ('unmatched','awaiting_customer','awaiting_review')`, [b.d])).rows[0];
  // Planerade eller bokförda av Bok efter senaste hämtningen syns inte i kopian än.
  const lastSync = (await tx.query("SELECT max(finished_at) AS at FROM ledger_syncs WHERE status = 'done'")).rows[0].at as Date | null;
  const pending = (await tx.query(
    `SELECT count(*)::int AS n, coalesce(sum(b.amount_ore),0)::bigint AS s FROM bank_transactions b
     WHERE b.card_id IS NULL AND b.booking_date <= $1 AND EXISTS (
       SELECT 1 FROM booking_intents i WHERE i.bank_transaction_id = b.id AND (i.state <> 'booked' OR i.state_changed_at > coalesce($2, '-infinity'::timestamptz)))`,
    [b.d, lastSync])).rows[0];
  const bankOre = Number(b.balance_ore);
  const differenceOre = ledger == null ? null : bankOre - ledger;
  const explainedOre = Number(open.s) + Number(pending.s);
  return {
    date: b.d as string, bankOre, ledgerOre: ledger, differenceOre, account: bankAccount,
    unbooked: { count: open.n as number, ore: Number(open.s) },
    notInCopy: { count: pending.n as number, ore: Number(pending.s) },
    unexplainedOre: differenceOre == null ? null : differenceOre - explainedOre,
  };
}
