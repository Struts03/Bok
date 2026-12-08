/**
 * Moms per period: kontrollista över det som inte är klart i Bok, och rutorna räknade ur huvudboken.
 * Inget lämnas in och inget bokförs här. Deklarationen lämnas från Fortnox momsrapport.
 */
import { withClients, type Db } from '../db/pool.js';
import { periodContaining, recentPeriods, vatBoxes, type VatPeriod, type VatPeriodKind } from '../domain/vat.js';
import type { LedgerPort } from '../ledger/port.js';
import { NotAllowedError } from './invoices.js';

export interface CheckItem { level: 'ok' | 'warn' | 'fail'; text: string; link?: string }

const today = () => new Date().toISOString().slice(0, 10);

/** Perioderna med deadline och sparad beräkning. Nästa deadline som inte passerat lyfts fram. */
export async function vatOverview(db: Db, clientId: string, now = today()) {
  return withClients(db, [clientId], async (tx) => {
    const kind = (await tx.query('SELECT vat_period FROM clients WHERE id = $1', [clientId])).rows[0].vat_period as VatPeriodKind;
    const periods = recentPeriods(kind, now, kind === 'month' ? 6 : 4);
    const reports = (await tx.query(
      "SELECT to_char(period_start,'YYYY-MM-DD') AS start, to_char(period_end,'YYYY-MM-DD') AS end, boxes, computed_at FROM vat_reports WHERE period_start >= $1", [periods.at(-1)!.start],
    )).rows;
    const items = periods.map((p) => {
      const r = reports.find((x) => x.start === p.start && x.end === p.end);
      return { ...p, closed: p.end < now, toPayOre: r ? Number(r.boxes['49'] ?? 0) : null, computedAt: r?.computed_at ?? null };
    });
    // Nästa att deklarera: den äldsta avslutade perioden vars deadline inte passerat.
    const due = items.filter((p) => p.closed && p.deadline >= now).at(-1) ?? null;
    return { kind, periods: items, due, daysLeft: due ? Math.round((Date.parse(due.deadline) - Date.parse(now)) / 86_400_000) : null };
  });
}

/** Det som i Bok inte är klart för perioden. */
export async function vatChecklist(db: Db, clientId: string, p: VatPeriod, lockedThrough: string | null): Promise<CheckItem[]> {
  return withClients(db, [clientId], async (tx) => {
    const out: CheckItem[] = [];
    const open = (await tx.query(
      `SELECT count(*)::int AS n FROM invoices WHERE invoice_date BETWEEN $1 AND $2
       AND status IN ('extracted','awaiting_review','awaiting_customer','blocked','approved','auto_approved')`, [p.start, p.end],
    )).rows[0].n as number;
    out.push(open
      ? { level: 'fail', text: `${open} underlag från perioden är inte bokförda än.`, link: '#/' }
      : { level: 'ok', text: 'Alla underlag i Bok från perioden är bokförda.' });
    const docs = (await tx.query(
      "SELECT count(*)::int AS n FROM documents WHERE extraction_status IN ('pending','needs_human','failed') AND received_at <= ($1::date + 45)", [p.end],
    )).rows[0].n as number;
    if (docs) out.push({ level: 'warn', text: `${docs} uppladdade dokument är inte tolkade. Några kan höra till perioden.`, link: '#/' });
    const bank = (await tx.query(
      "SELECT count(*)::int AS n FROM bank_transactions WHERE booking_date BETWEEN $1 AND $2 AND status IN ('unmatched','awaiting_customer','awaiting_review')", [p.start, p.end],
    )).rows[0].n as number;
    const imported = (await tx.query('SELECT count(*)::int AS n FROM bank_transactions WHERE booking_date BETWEEN $1 AND $2', [p.start, p.end])).rows[0].n as number;
    if (bank) out.push({ level: 'fail', text: `${bank} bankrader i perioden saknar underlag eller bokning.`, link: `#/k/${clientId}/bank` });
    else if (imported) out.push({ level: 'ok', text: 'Alla bankrader i perioden är avstämda.' });
    else out.push({ level: 'warn', text: 'Inga bankrader är inlästa för perioden, så Bok kan inte se om något kvitto saknas.', link: `#/k/${clientId}/bank` });
    out.push(lockedThrough && lockedThrough >= p.end
      ? { level: 'ok', text: `Perioden är låst i Fortnox (till och med ${lockedThrough}).` }
      : { level: 'warn', text: 'Perioden är inte låst i Fortnox. Lås den när momsen är redovisad, så att inget bokförs i den i efterhand.' });
    return out;
  });
}

export async function vatPeriodDetail(db: Db, ledger: LedgerPort, clientId: string, start: string) {
  const kind = await withClients(db, [clientId], async (tx) => (await tx.query('SELECT vat_period FROM clients WHERE id = $1', [clientId])).rows[0].vat_period as VatPeriodKind);
  const p = periodContaining(kind, start);
  const lockedThrough = await ledger.lockedThrough().catch(() => null);
  const checklist = await vatChecklist(db, clientId, p, lockedThrough);
  const report = await withClients(db, [clientId], async (tx) => (await tx.query(
    'SELECT boxes, warnings, rows_count, computed_by, computed_at FROM vat_reports WHERE period_start = $1 AND period_end = $2', [p.start, p.end],
  )).rows[0] ?? null);
  return { period: p, checklist, report, canCompute: !!ledger.periodRows };
}

/** Räknar rutorna ur huvudbokens verifikationer och sparar resultatet. Tar en stund mot Fortnox. */
export async function computeVat(db: Db, ledger: LedgerPort, user: { name: string }, clientId: string, start: string) {
  if (!ledger.periodRows) throw new NotAllowedError('Huvudboken kan inte läsa verifikationer');
  const kind = await withClients(db, [clientId], async (tx) => (await tx.query('SELECT vat_period FROM clients WHERE id = $1', [clientId])).rows[0].vat_period as VatPeriodKind);
  const p = periodContaining(kind, start);
  const rows = await ledger.periodRows(p.start, p.end);
  const r = vatBoxes(rows);
  await withClients(db, [clientId], (tx) => tx.query(
    `INSERT INTO vat_reports (client_id, period_start, period_end, boxes, warnings, rows_count, computed_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (client_id, period_start, period_end) DO UPDATE SET boxes = EXCLUDED.boxes, warnings = EXCLUDED.warnings,
       rows_count = EXCLUDED.rows_count, computed_by = EXCLUDED.computed_by, computed_at = now()`,
    [clientId, p.start, p.end, JSON.stringify(r.boxes), JSON.stringify(r.warnings), rows.length, user.name],
  ));
  return vatPeriodDetail(db, ledger, clientId, start);
}
