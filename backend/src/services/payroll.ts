/**
 * Lönekörning: anställda, månadens lön, verifikation i Fortnox och arbetsgivardeklarationen.
 * En körning per utbetalningsmånad. Raderna fryses när körningen startar, så att ett nytt försök
 * bokför exakt samma verifikation och hittar den om den redan skapats.
 */
import { z } from 'zod';
import { withClients, type Db } from '../db/pool.js';
import { agi, defaultTax, feeRate, maskPnr, normalizePnr, payLine, payrollVoucher, type Employee, type PayLine } from '../domain/payroll.js';
import type { LedgerPort, LedgerRef } from '../ledger/port.js';
import { ConflictError, NotAllowedError } from './invoices.js';

export const EmployeeInput = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(120),
  pnr: z.string().max(20),
  isOwner: z.boolean(),
  monthlySalaryOre: z.number().int().min(0).max(1_000_000_000),
  taxPct: z.number().min(0).max(60),
  taxOre: z.number().int().min(0).max(1_000_000_000).nullable(),
  active: z.boolean().default(true),
});

export const PayrollInput = z.object({
  payDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  items: z.array(z.object({ employeeId: z.string().uuid(), grossOre: z.number().int().min(0).max(1_000_000_000), taxOre: z.number().int().min(0).max(1_000_000_000) })).min(1).max(100),
});

const toEmployee = (r: Record<string, unknown>): Employee & { active: boolean } => ({
  id: r.id as string, name: r.name as string, pnr: r.pnr as string, isOwner: r.is_owner as boolean,
  monthlySalaryOre: Number(r.monthly_salary_ore), taxPct: Number(r.tax_pct), taxOre: r.tax_ore == null ? null : Number(r.tax_ore), active: r.active as boolean,
});
const refText = (r: LedgerRef) => (r.kind === 'voucher' ? `${r.series}${r.number}` : '');
const marker = (runId: string) => `lon-${runId.slice(0, 8)}`;
const masked = (l: PayLine) => ({ ...l, pnr: maskPnr(l.pnr) });

export async function payrollState(db: Db, clientId: string, today = new Date().toISOString().slice(0, 10)) {
  return withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT bank_account FROM clients WHERE id = $1', [clientId])).rows[0];
    const emps = (await tx.query('SELECT * FROM employees ORDER BY active DESC, is_owner DESC, name')).rows.map(toEmployee);
    const runs = (await tx.query(`SELECT id, period, to_char(pay_date,'YYYY-MM-DD') AS pay_date, lines, status, voucher_ref, error, started_by, finished_at, agi_filed_by, agi_filed_at
      FROM payroll_runs ORDER BY period DESC LIMIT 24`)).rows;
    const period = today.slice(0, 7);
    const year = Number(today.slice(0, 4));
    const current = runs.find((r) => r.period === period) ?? null;
    const draft = current ? null : emps.filter((e) => e.active && e.monthlySalaryOre > 0).map((e) => masked(payLine(e, e.monthlySalaryOre, defaultTax(e, e.monthlySalaryOre), year)));
    // Lön till ägaren räknas i 3:12 för det år den betalas ut.
    const warnings: string[] = [];
    if (today.slice(5, 7) === '12' && !current && emps.some((e) => e.active && e.isOwner)) warnings.push('Lön som ska räknas för året måste betalas ut senast 31 december.');
    const unfiled = runs.filter((r) => r.status === 'done' && !r.agi_filed_at);
    return {
      bankAccount: c.bank_account as number,
      period, defaultPayDate: `${period}-25`,
      employees: emps.map((e) => ({ ...e, pnr: maskPnr(e.pnr), fee: feeRate(Number(e.pnr.slice(0, 4)), year) })),
      draft, warnings,
      runs: runs.map((r) => {
        const lines = r.lines as PayLine[];
        const a = agi(r.period, lines);
        return {
          id: r.id, period: r.period, payDate: r.pay_date, status: r.status, voucherRef: r.voucher_ref, error: r.error, by: r.started_by, at: r.finished_at,
          lines: lines.map(masked), grossOre: lines.reduce((s, l) => s + l.grossOre, 0),
          agi: { ...a, individuals: a.individuals.map((i) => ({ ...i, pnr: maskPnr(i.pnr), fields: { ...i.fields, '215': maskPnr(i.pnr) } })) },
          agiFiled: r.agi_filed_at ? { by: r.agi_filed_by, at: r.agi_filed_at } : null,
        };
      }),
      agiDue: unfiled.map((r) => ({ period: r.period as string, due: agi(r.period, r.lines).due })),
    };
  });
}

export async function saveEmployee(db: Db, actor: string, clientId: string, input: z.infer<typeof EmployeeInput>) {
  // Vid ändring betyder ett tomt personnummer att det gamla behålls.
  const keep = !!input.id && !input.pnr.trim();
  const pnr = keep ? null : normalizePnr(input.pnr);
  if (!keep && !pnr) throw new NotAllowedError('Personnumret stämmer inte. Skriv det som ÅÅÅÅMMDD-NNNN.');
  return withClients(db, [clientId], async (tx) => {
    const vals = [input.name, pnr, input.isOwner, input.monthlySalaryOre, input.taxPct, input.taxOre, input.active, actor];
    try {
      if (input.id) {
        const r = await tx.query(`UPDATE employees SET name=$2, pnr=coalesce($3, pnr), is_owner=$4, monthly_salary_ore=$5, tax_pct=$6, tax_ore=$7, active=$8, updated_by=$9 WHERE id=$1 RETURNING id`, [input.id, ...vals]);
        if (!r.rowCount) throw new NotAllowedError('Den anställda finns inte');
        return { id: input.id };
      }
      return { id: (await tx.query(`INSERT INTO employees (client_id, name, pnr, is_owner, monthly_salary_ore, tax_pct, tax_ore, active, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [clientId, ...vals])).rows[0].id as string };
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new ConflictError('Det finns redan en anställd med det personnumret');
      throw e;
    }
  });
}

/** Bokför månadens lön. Ett nytt försök efter ett fel bokför samma rader och skapar ingen dubblett. */
export async function postPayroll(db: Db, ledger: LedgerPort, actor: string, clientId: string, input: z.infer<typeof PayrollInput>, now = new Date()) {
  const period = input.payDate.slice(0, 7);
  const { run, series } = await withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT receipt_series, bank_account FROM clients WHERE id = $1', [clientId])).rows[0];
    const existing = (await tx.query('SELECT id, voucher, status, started_at FROM payroll_runs WHERE period = $1 FOR UPDATE', [period])).rows[0];
    if (existing?.status === 'done') throw new ConflictError(`Lönen för ${period} är redan bokförd`);
    if (existing?.status === 'booking' && now.getTime() - new Date(existing.started_at).getTime() < 10 * 60_000) throw new ConflictError('Lönen bokförs just nu');
    if (existing) {
      await tx.query("UPDATE payroll_runs SET status = 'booking', error = NULL, started_by = $2, started_at = now() WHERE id = $1", [existing.id, actor]);
      return { run: { id: existing.id as string, voucher: existing.voucher }, series: c.receipt_series as string };
    }
    const emps = new Map((await tx.query('SELECT * FROM employees WHERE id = ANY($1::uuid[])', [input.items.map((i) => i.employeeId)])).rows.map((r) => [r.id as string, toEmployee(r)]));
    const year = Number(period.slice(0, 4));
    const lines = input.items.filter((i) => i.grossOre > 0).map((i) => {
      const e = emps.get(i.employeeId);
      if (!e) throw new NotAllowedError('Den anställda finns inte');
      return payLine(e, i.grossOre, i.taxOre, year);
    });
    if (!lines.length) throw new NotAllowedError('Ingen lön att bokföra');
    if (new Set(lines.map((l) => l.employeeId)).size !== lines.length) throw new NotAllowedError('Samma anställda finns två gånger');
    const voucher = payrollVoucher(period, input.payDate, lines, c.bank_account);
    const id = (await tx.query('INSERT INTO payroll_runs (client_id, period, pay_date, lines, voucher, started_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [clientId, period, input.payDate, JSON.stringify(lines), JSON.stringify(voucher), actor])).rows[0].id as string;
    return { run: { id, voucher }, series: c.receipt_series as string };
  });

  const v = run.voucher as ReturnType<typeof payrollVoucher>;
  try {
    const locked = await ledger.lockedThrough();
    if (locked && v.date <= locked) throw new NotAllowedError(`Perioden är låst i Fortnox till och med ${locked}`);
    const p = { series, transactionDate: v.date, description: v.description, lines: v.lines };
    const ref = (await ledger.findVoucher(p, marker(run.id))) ?? (await ledger.createVoucher(p, marker(run.id)));
    await withClients(db, [clientId], (tx) => tx.query("UPDATE payroll_runs SET status = 'done', voucher_ref = $2, finished_at = now() WHERE id = $1", [run.id, refText(ref)]));
    return { status: 'done' as const, ref: refText(ref) };
  } catch (e) {
    const msg = String((e as Error).message).slice(0, 500);
    await withClients(db, [clientId], (tx) => tx.query("UPDATE payroll_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1", [run.id, msg]));
    if (e instanceof NotAllowedError) throw e;
    return { status: 'failed' as const, error: msg };
  }
}

/** Släng en misslyckad körning, men bara om verifikationen bevisligen inte finns i Fortnox. */
export async function discardPayroll(db: Db, ledger: LedgerPort, clientId: string, runId: string) {
  const r = await withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT receipt_series FROM clients WHERE id = $1', [clientId])).rows[0];
    return { run: (await tx.query('SELECT id, voucher, status FROM payroll_runs WHERE id = $1', [runId])).rows[0], series: c.receipt_series as string };
  });
  if (!r.run) throw new NotAllowedError('Körningen finns inte');
  if (r.run.status !== 'failed') throw new ConflictError('Bara en misslyckad körning kan slängas');
  const v = r.run.voucher;
  if (await ledger.findVoucher({ series: r.series, transactionDate: v.date, description: v.description, lines: v.lines }, marker(runId))) {
    throw new ConflictError('Verifikationen finns redan i Fortnox. Försök igen i stället, så markeras lönen som bokförd.');
  }
  await withClients(db, [clientId], (tx) => tx.query("DELETE FROM payroll_runs WHERE id = $1 AND status = 'failed'", [runId]));
}

export async function markAgiFiled(db: Db, actor: string, clientId: string, runId: string) {
  await withClients(db, [clientId], async (tx) => {
    const r = await tx.query("UPDATE payroll_runs SET agi_filed_by = $2, agi_filed_at = now() WHERE id = $1 AND status = 'done' AND agi_filed_at IS NULL", [runId, actor]);
    if (!r.rowCount) throw new NotAllowedError('Lönen är inte bokförd, eller deklarationen är redan markerad som lämnad');
  });
}
