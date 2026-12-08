/**
 * Banken: import av kontoutdrag, matchning mot fakturor och kvitton, frågor om saknade
 * kvitton, bokning enligt bankregler och konsultens beslut om resten.
 */
import { createHash } from 'node:crypto';
import {
  bankLines, fingerprints, matchBankLine, nameTokens, parseStatement,
  type BankLine, type BankMatch, type BankRule, type OpenCardReceipt, type OpenPayable,
} from '../domain/bank.js';
import type { VoucherLine } from '../domain/types.js';
import { assertBalanced } from '../domain/voucher.js';
import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import type { IntentPayload } from '../outbox/worker.js';
import { ConflictError, NotAllowedError, newMarker } from './invoices.js';
import { SOLO_MIN_HISTORY } from './rules.js';

type Actor = { id: string; name: string };
const kr = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/* ---------- Import ---------- */

export async function importStatement(db: Db, user: Actor, clientId: string, f: { filename: string; bytes: Buffer }, opts: { lockedThrough?: string | null; today?: string } = {}) {
  let parsed;
  try {
    parsed = parseStatement(f.bytes);
  } catch (e) {
    throw new NotAllowedError((e as Error).message);
  }
  if (parsed.lines.length === 0) throw new NotAllowedError('Filen innehåller inga bokförda transaktioner');
  const fps = fingerprints(parsed.lines);
  const sha256 = createHash('sha256').update(f.bytes).digest('hex');
  const result = await withClients(db, [clientId], async (tx) => {
    const imp = (await tx.query(
      `INSERT INTO bank_imports (client_id, filename, format, sha256, rows_total, rows_new, rows_skipped, imported_by)
       VALUES ($1,$2,$3,$4,$5,0,$6,$7) RETURNING id`,
      [clientId, f.filename, parsed.format, sha256, parsed.lines.length, parsed.skipped.length, user.name],
    )).rows[0].id as string;
    let added = 0;
    for (let i = 0; i < parsed.lines.length; i++) {
      const l = parsed.lines[i]!;
      const r = await tx.query(
        `INSERT INTO bank_transactions (client_id, import_id, fingerprint, booking_date, amount_ore, text, reference)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (client_id, fingerprint) DO NOTHING`,
        [clientId, imp, fps[i], l.date, l.amountOre, l.text.slice(0, 500), l.reference?.slice(0, 140) ?? null],
      );
      added += r.rowCount ?? 0;
    }
    await tx.query('UPDATE bank_imports SET rows_new = $2 WHERE id = $1', [imp, added]);
    await audit(tx, { clientId, actor: user.name, entity: 'bank_import', entityId: imp, action: 'imported', data: { filename: f.filename, format: parsed.format, total: parsed.lines.length, added, skipped: parsed.skipped.length } });
    return { importId: imp, format: parsed.format, total: parsed.lines.length, added, duplicates: parsed.lines.length - added, skipped: parsed.skipped };
  });
  const matched = await reconcileBank(db, clientId, 'bankmatchning', opts);
  return { ...result, matched };
}

/* ---------- Matchning ---------- */

export interface ReconcileSummary { payments: number; receipts: number; rules: number; questions: number; review: number }

/**
 * Går igenom öppna bankrader och gör det som går utan människa. Körs efter import och
 * regelbundet, så att ett kvitto som kommer in senare kopplas till sin bankrad.
 * Rader som en människa har avgjort rörs inte.
 */
export async function reconcileBank(db: Db, clientId: string, actor: string, opts: { lockedThrough?: string | null; today?: string } = {}): Promise<ReconcileSummary> {
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const sum: ReconcileSummary = { payments: 0, receipts: 0, rules: 0, questions: 0, review: 0 };
  await withClients(db, [clientId], async (tx) => {
    const client = (await tx.query('SELECT * FROM clients WHERE id = $1', [clientId])).rows[0];
    if (!client) return;
    // Ett kvitto som dragits på kortet syns som en egen rad bara om kortet dras från samma konto.
    const cardOnBank = client.company_card_account === client.bank_account;

    // Kvitton som avvisats efter matchningen: släpp bankraden igen.
    await tx.query(
      `UPDATE bank_transactions b SET status = 'unmatched', invoice_id = NULL, match = NULL, version = b.version + 1
       FROM invoices i WHERE i.id = b.invoice_id AND b.status = 'matched' AND b.decided_by IS NULL AND i.status IN ('rejected','duplicate')`,
    );

    const rows = (await tx.query(
      `SELECT id, to_char(booking_date,'YYYY-MM-DD') AS date, amount_ore, text, reference, status, match,
              EXISTS (SELECT 1 FROM questions q WHERE q.bank_transaction_id = b.id) AS asked
       FROM bank_transactions b
       WHERE status IN ('unmatched','awaiting_customer','awaiting_review') AND decided_by IS NULL
       ORDER BY booking_date, created_at FOR UPDATE SKIP LOCKED`,
    )).rows;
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
    const receipts: OpenCardReceipt[] = cardOnBank ? (await tx.query(
      `SELECT i.id, i.supplier_name, i.total_ore, to_char(i.invoice_date,'YYYY-MM-DD') AS date
       FROM invoices i WHERE i.kind = 'receipt' AND i.paid_with = 'company_card' AND i.status NOT IN ('rejected','duplicate')
         AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.invoice_id = i.id)`,
    )).rows.map((r) => ({ invoiceId: r.id, supplierName: r.supplier_name, totalOre: Number(r.total_ore), date: r.date })) : [];
    const rules: BankRule[] = (await tx.query(`SELECT * FROM bank_rules WHERE mode <> 'paused'`)).rows.map((r) => ({
      id: r.id, pattern: r.pattern, direction: r.direction, account: r.account, vatRate: Number(r.vat_rate), mode: r.mode, approved: r.approved_by != null,
    }));
    const rulesById = new Map(rules.map((r) => [r.id, r]));

    for (const row of rows) {
      const line: BankLine = { date: row.date, amountOre: Number(row.amount_ore), text: row.text, reference: row.reference ?? undefined };
      const m = matchBankLine(line, { payables, receipts, rules });
      const set = (status: string, extra: { invoiceId?: string; ruleId?: string } = {}) => tx.query(
        `UPDATE bank_transactions SET status = $2, match = $3, invoice_id = coalesce($4, invoice_id), bank_rule_id = coalesce($5, bank_rule_id), version = version + 1
         WHERE id = $1 AND (status <> $2 OR match IS DISTINCT FROM $3::jsonb OR $4::uuid IS NOT NULL)`,
        [row.id, status, JSON.stringify(m), extra.invoiceId ?? null, extra.ruleId ?? null],
      );
      const locked = !!opts.lockedThrough && line.date <= opts.lockedThrough;

      if (m.kind === 'supplier_payment' && m.sure && !locked) {
        const p = payables.find((x) => x.invoiceId === m.invoiceId)!;
        payables.splice(payables.indexOf(p), 1);
        await set('planned', { invoiceId: p.invoiceId });
        await planPayment(tx, clientId, row.id, p, line, client.bank_account, null);
        await closeQuestion(tx, clientId, row.id, 'Betalningen hörde till en faktura som redan var bokförd.', null);
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'matched_payment', data: { invoiceId: p.invoiceId, why: m.why } });
        sum.payments++;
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
        await planVoucher(tx, clientId, row.id, line, bankLines(line.amountOre, client.bank_account, rule.account, rule.vatRate), client.receipt_series, `Bank: ${line.text}`, null);
        await audit(tx, { clientId, actor, entity: 'bank_transaction', entityId: row.id, action: 'booked_by_rule', data: { ruleId: rule.id, pattern: rule.pattern, account: rule.account } });
        sum.rules++;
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
          [clientId, row.id, missingReceiptText(line), 'Bok, automatiskt'],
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

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const fmtDate = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('sv-SE', { day: 'numeric', month: 'long', timeZone: 'UTC' });

export function missingReceiptText(l: BankLine) {
  return `Vi hittar inget kvitto för ${kr.format(-l.amountOre / 100)} kr den ${fmtDate(l.date)} (${l.text}). Fota kvittot eller ladda upp det här. Var köpet privat, skriv det, så bokför vi det som en skuld till företaget.`;
}

async function closeQuestion(tx: Tx, clientId: string, bankTxId: string, answer: string, documentId: string | null) {
  const r = await tx.query(
    `UPDATE questions SET answer = $2, answer_document_id = $3, answered_at = now() WHERE bank_transaction_id = $1 AND answered_at IS NULL RETURNING id`,
    [bankTxId, answer, documentId],
  );
  for (const q of r.rows) await audit(tx, { clientId, actor: 'bankmatchning', entity: 'question', entityId: q.id, action: 'closed', data: { answer } });
}

async function planPayment(tx: Tx, clientId: string, bankTxId: string, p: OpenPayable & { ledgerRef: string }, l: BankLine, bankAccount: number, approvedBy: string | null) {
  const payload: IntentPayload = {
    supplierPayment: { invoiceId: p.invoiceId, invoiceRef: p.ledgerRef, amountOre: -l.amountOre, paymentDate: l.date, bankAccount },
  };
  return insertIntent(tx, clientId, bankTxId, 'supplier_payment', payload, approvedBy);
}

async function planVoucher(tx: Tx, clientId: string, bankTxId: string, l: BankLine, lines: VoucherLine[], series: string, description: string, approvedBy: string | null) {
  assertBalanced(lines);
  const payload: IntentPayload = { voucher: { series, transactionDate: l.date, description: description.slice(0, 200), lines } };
  return insertIntent(tx, clientId, bankTxId, 'voucher', payload, approvedBy);
}

async function insertIntent(tx: Tx, clientId: string, bankTxId: string, kind: 'voucher' | 'supplier_payment', payload: IntentPayload, approvedBy: string | null) {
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
  | { action: 'ignore'; note: string };

export async function decideBankTransaction(db: Db, user: Actor, clientId: string, id: string, expectedVersion: number, d: BankDecision, opts: { lockedThrough?: string | null } = {}) {
  return withClients(db, [clientId], async (tx) => {
    const row = (await tx.query(
      `SELECT *, to_char(booking_date,'YYYY-MM-DD') AS date FROM bank_transactions WHERE id = $1 FOR UPDATE`, [id],
    )).rows[0];
    if (!row) throw new NotAllowedError('Bankraden finns inte');
    if (row.version !== expectedVersion) throw new ConflictError('Bankraden har ändrats av någon annan. Ladda om.');
    if (!['unmatched', 'awaiting_customer', 'awaiting_review'].includes(row.status)) throw new ConflictError('Bankraden är redan avgjord');
    const line: BankLine = { date: row.date, amountOre: Number(row.amount_ore), text: row.text, reference: row.reference ?? undefined };
    const client = (await tx.query('SELECT * FROM clients WHERE id = $1', [clientId])).rows[0];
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
        lines = bankLines(line.amountOre, client.bank_account, d.account, d.vatRate);
      } catch (e) {
        throw new NotAllowedError((e as Error).message);
      }
      await done('planned', { note: d.note });
      await planVoucher(tx, clientId, id, line, lines, client.receipt_series, `Bank: ${line.text}`, user.id);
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
        await done('matched', { invoiceId: inv.id });
        await closeQuestion(tx, clientId, id, 'Kvittot är kopplat till köpet.', inv.document_id);
      } else {
        if (inv.kind !== 'invoice' || inv.status !== 'booked' || !inv.ledger_ref) throw new NotAllowedError('Fakturan måste vara bokförd innan betalningen kan kopplas');
        await done('planned', { invoiceId: inv.id });
        await planPayment(tx, clientId, id, {
          invoiceId: inv.id, supplierName: inv.supplier_name, invoiceNo: inv.invoice_no, totalOre: Number(inv.total_ore), invoiceDate: inv.invoice_date, ledgerRef: inv.ledger_ref,
        }, line, client.bank_account, user.id);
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

export async function bankOverview(db: Db, clientId: string, filter: 'open' | 'all') {
  return withClients(db, [clientId], async (tx) => {
    const tr = (await tx.query(
      `SELECT b.id, to_char(b.booking_date,'YYYY-MM-DD') AS date, b.amount_ore, b.text, b.reference, b.status, b.match, b.note, b.version,
              b.invoice_id, i.kind AS invoice_kind, i.supplier_name, i.invoice_no, r.pattern AS rule_pattern, u.name AS decided_by_name,
              (SELECT state FROM booking_intents bi WHERE bi.bank_transaction_id = b.id ORDER BY created_at DESC LIMIT 1) AS intent_state,
              (SELECT ledger_ref FROM booking_intents bi WHERE bi.bank_transaction_id = b.id ORDER BY created_at DESC LIMIT 1) AS ledger_ref,
              q.text AS question, q.answer, q.answered_at
       FROM bank_transactions b
       LEFT JOIN invoices i ON i.id = b.invoice_id
       LEFT JOIN bank_rules r ON r.id = b.bank_rule_id
       LEFT JOIN users u ON u.id = b.decided_by
       LEFT JOIN LATERAL (SELECT * FROM questions WHERE bank_transaction_id = b.id ORDER BY created_at DESC LIMIT 1) q ON true
       WHERE $1 = 'all' OR b.status IN ('unmatched','awaiting_customer','awaiting_review')
       ORDER BY b.booking_date DESC, b.created_at DESC LIMIT 500`,
      [filter],
    )).rows.map((r) => ({ ...r, amount_ore: Number(r.amount_ore), suggested_pattern: suggestPattern(r.text) }));
    const counts = (await tx.query(
      `SELECT status, count(*)::int AS n FROM bank_transactions GROUP BY status`,
    )).rows.reduce((a: Record<string, number>, r) => ({ ...a, [r.status]: r.n }), {});
    const imports = (await tx.query(
      `SELECT id, filename, format, rows_total, rows_new, rows_skipped, imported_by, created_at FROM bank_imports ORDER BY created_at DESC LIMIT 10`,
    )).rows;
    const rules = (await tx.query(
      `SELECT r.*, p.name AS proposed_by_name, a.name AS approved_by_name,
              (SELECT count(*)::int FROM bank_transactions b WHERE b.bank_rule_id = r.id) AS used
       FROM bank_rules r JOIN users p ON p.id = r.proposed_by LEFT JOIN users a ON a.id = r.approved_by
       ORDER BY r.mode = 'paused', r.created_at DESC`,
    )).rows.map((r) => ({ ...r, vat_rate: Number(r.vat_rate) }));
    const client = (await tx.query('SELECT bank_account, missing_receipt_days, solo_mode, company_card_account FROM clients WHERE id = $1', [clientId])).rows[0];
    return { transactions: tr, counts, imports, rules, settings: client, soloMinHistory: SOLO_MIN_HISTORY };
  });
}

/** Öppna fakturor och kvitton med samma belopp, för att koppla en bankrad för hand. */
export async function matchCandidates(db: Db, clientId: string, bankTxId: string) {
  return withClients(db, [clientId], async (tx) => {
    const b = (await tx.query('SELECT amount_ore FROM bank_transactions WHERE id = $1', [bankTxId])).rows[0];
    if (!b) throw new NotAllowedError('Bankraden finns inte');
    return (await tx.query(
      `SELECT i.id, i.kind, i.supplier_name, i.invoice_no, i.total_ore, to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date, i.status, i.paid_with
       FROM invoices i WHERE i.total_ore = $1 AND i.status NOT IN ('rejected','duplicate')
         AND ((i.kind = 'invoice' AND i.status = 'booked') OR (i.kind = 'receipt' AND i.paid_with = 'company_card'))
         AND NOT EXISTS (SELECT 1 FROM bank_transactions x WHERE x.invoice_id = i.id)
       ORDER BY abs(i.invoice_date - (SELECT booking_date FROM bank_transactions WHERE id = $2)) LIMIT 20`,
      [-Number(b.amount_ore), bankTxId],
    )).rows.map((r) => ({ ...r, total_ore: Number(r.total_ore) }));
  });
}

export type { BankMatch };
