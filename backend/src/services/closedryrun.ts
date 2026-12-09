/**
 * Facitkörning för en redan bokförd månad. Läser ett kontoutdrag, kör Boks matchning och
 * stängningskontrollerna och jämför med Boks kopia av bokföringen. Skriver ingenting:
 * varken bankrader, saldon, bokningar eller något i Fortnox. Allt läses i en transaktion som rullas tillbaka.
 */
import type { Db } from '../db/pool.js';
import { withClients } from '../db/pool.js';
import { ledgerBankEntries, LEDGER_MATCH_DAYS, matchBankLine, parseStatement, type BankRule, type OpenCardReceipt, type OpenPayable } from '../domain/bank.js';
import { compareWithLedger, type DryEntry, type DryLine, type Proposal } from '../domain/dryrun.js';
import { monthCloseReview, periodBounds } from '../domain/monthclose.js';
import { loadMonthCloseInput } from './monthclose.js';

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Avbryter transaktionen så att inget av det som lästs kan ha skrivits. */
class Rollback extends Error { constructor(readonly value: unknown) { super('rollback'); } }

export async function closeDryRun(db: Db, clientId: string, period: string, file: Buffer, today = new Date().toISOString().slice(0, 10)) {
  const parsed = parseStatement(file);
  const p = periodBounds(period);
  const lines = parsed.lines.map((l, idx) => ({ ...l, idx })).filter((l) => l.date >= p.from && l.date <= p.to);
  try {
    await withClients(db, [clientId], async (tx) => {
      await tx.query('SET TRANSACTION READ ONLY');
      const client = (await tx.query('SELECT bank_account FROM clients WHERE id = $1', [clientId])).rows[0];
      if (!client) throw new Rollback(null);
      const bankAccount: number = client.bank_account;

      // Samma sammanhang som bankmatchningen, men med alla Boks bokförda leverantörsfakturor:
      // månaden är redan avgjord, så "redan matchad" säger inget om vad Bok hade gjort då.
      const payables: OpenPayable[] = (await tx.query(
        `SELECT i.id, i.supplier_name, i.invoice_no, i.ocr, i.total_ore, to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date, to_char(i.due_date,'YYYY-MM-DD') AS due_date
         FROM invoices i WHERE i.kind = 'invoice' AND i.status = 'booked'`)).rows
        .map((r) => ({ invoiceId: r.id, supplierName: r.supplier_name, invoiceNo: r.invoice_no, ocr: r.ocr, totalOre: Number(r.total_ore), invoiceDate: r.invoice_date, dueDate: r.due_date }));
      const receipts: OpenCardReceipt[] = (await tx.query(
        `SELECT i.id, i.supplier_name, i.total_ore, to_char(i.invoice_date,'YYYY-MM-DD') AS date FROM invoices i
         WHERE i.kind = 'receipt' AND i.paid_with = 'company_card' AND i.status = 'booked'`)).rows
        .map((r) => ({ invoiceId: r.id, supplierName: r.supplier_name, totalOre: Number(r.total_ore), date: r.date }));
      const receiptAccounts = new Map<string, number[]>((await tx.query(
        `SELECT bi.invoice_id, array_agg(DISTINCT (l->>'account')::int) AS a FROM booking_intents bi,
           jsonb_array_elements(coalesce(bi.payload->'voucher'->'lines', '[]'::jsonb)) l
         WHERE bi.invoice_id IS NOT NULL AND (l->>'account')::int <> $1 GROUP BY 1`, [bankAccount])).rows.map((r) => [r.invoice_id, r.a]));
      const cards = (await tx.query('SELECT id, account, kind, active, payment_pattern FROM cards')).rows;
      const cardAccount = new Map<string, number>(cards.map((k) => [k.id, k.account]));
      const cardsToPay = cards.filter((k) => k.kind === 'credit' && k.active && k.payment_pattern).map((k) => ({ cardId: k.id as string, pattern: k.payment_pattern as string }));
      const rules: BankRule[] = (await tx.query(`SELECT * FROM bank_rules WHERE mode <> 'paused'`)).rows.map((r) => ({
        id: r.id, pattern: r.pattern, direction: r.direction, account: r.account, vatRate: Number(r.vat_rate), mode: r.mode, approved: r.approved_by != null }));
      const ruleAccount = new Map(rules.map((r) => [r.id, r.account]));

      const dry: DryLine[] = lines.map((l) => {
        const m = matchBankLine(l, { payables, receipts, rules, cardsToPay, receivables: [] });
        const proposal: Proposal =
          m.kind === 'supplier_payment' ? { kind: m.kind, label: 'Betalning av leverantörsfaktura', accounts: [2440], sure: m.sure, why: m.why }
          : m.kind === 'customer_payment' ? { kind: m.kind, label: `Inbetalning på kundfaktura ${m.invoiceNumber}`, accounts: [1510], sure: m.sure, why: m.why }
          : m.kind === 'card_payment' ? { kind: m.kind, label: 'Betalning av kortfakturan', accounts: [cardAccount.get(m.cardId)!], sure: m.sure, why: m.why }
          : m.kind === 'rule' ? { kind: m.kind, label: 'Bankregel', accounts: [ruleAccount.get(m.ruleId)!], sure: m.sure, why: m.why }
          : m.kind === 'receipt' ? { kind: m.kind, label: 'Kvitto i Bok', accounts: receiptAccounts.get(m.invoiceId) ?? null, sure: m.sure, why: m.why }
          : { kind: 'none', label: 'Hade frågat dig', accounts: null, sure: false, why: m.why };
        return { idx: l.idx, date: l.date, amountOre: l.amountOre, text: l.text, proposal };
      });

      const from = addDays(p.from, -LEDGER_MATCH_DAYS), to = addDays(p.to, LEDGER_MATCH_DAYS);
      const ledgerRows = (await tx.query(
        `SELECT v.external_id AS voucher, to_char(v.voucher_date,'YYYY-MM-DD') AS date, coalesce(v.description,'') AS text, r.account, r.debit_ore, r.credit_ore
         FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id
         WHERE v.voucher_date BETWEEN $2 AND $3 AND v.id IN (SELECT voucher_id FROM ledger_rows WHERE account = $1)`, [bankAccount, from, to])).rows
        .map((x) => ({ voucher: x.voucher as string, date: x.date as string, text: x.text as string, account: Number(x.account), debitOre: Number(x.debit_ore), creditOre: Number(x.credit_ore) }));
      const counter = new Map<string, Set<number>>(), texts = new Map<string, string>();
      for (const r of ledgerRows) {
        texts.set(r.voucher, r.text);
        if (r.account !== bankAccount) (counter.get(r.voucher) ?? counter.set(r.voucher, new Set()).get(r.voucher)!).add(r.account);
      }
      const entries: DryEntry[] = ledgerBankEntries(ledgerRows, bankAccount)
        .map((e) => ({ ...e, text: texts.get(e.voucher) ?? '', counter: [...(counter.get(e.voucher) ?? [])].sort() }));
      const comparison = compareWithLedger(dry, entries, p);

      // Stängningskontrollerna med kontoutdraget i stället för bankraderna i Bok.
      const input = await loadMonthCloseInput(tx, clientId, period, today);
      const balances = parsed.balances;
      const atEnd = balances.filter((b) => b.date <= p.to).at(-1) ?? null;
      const opening = [parsed.opening, ...balances].filter((b) => b && b.date < p.from).sort((a, b) => a!.date.localeCompare(b!.date)).at(-1) ?? null;
      const paired = new Set(comparison.rows.filter((r) => r.voucher).map((r) => r.idx));
      input.bank = {
        balance: atEnd ? { date: atEnd.date, ore: atEnd.balanceOre } : null,
        opening: opening ? { date: opening.date, ore: opening.balanceOre } : null,
        linesBetweenOre: opening && atEnd ? parsed.lines.filter((l) => l.date > opening.date && l.date <= atEnd.date).reduce((s, l) => s + l.amountOre, 0) : 0,
        coveredThrough: parsed.period?.to ?? parsed.lines.map((l) => l.date).sort().at(-1) ?? null,
        coverageProven: (parsed.period?.to ?? '') >= p.to,
        rows: lines.map((l) => ({ id: `rad-${l.idx + 1}`, date: l.date, amountOre: l.amountOre, text: l.text, status: paired.has(l.idx) ? 'in_ledger' : 'unmatched', card: false })),
      };
      const review = monthCloseReview(input);
      throw new Rollback({ period, label: p.label, format: parsed.format, skipped: parsed.skipped.length, outsidePeriod: parsed.lines.length - lines.length, bankAccount, ...comparison, review });
    });
  } catch (e) {
    if (e instanceof Rollback) return e.value;
    throw e;
  }
  return null;
}
