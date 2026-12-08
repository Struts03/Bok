/**
 * Bokslutet för ett räkenskapsår i Boks kopia av huvudboken: utkastet sparas, förslaget räknas
 * om varje gång, och bokslutsverifikationerna bokförs i Fortnox när någon ber om det.
 */
import { z } from 'zod';
import { withClients, type Db, type Tx } from '../db/pool.js';
import type { AccountInfo, LedgerEntry } from '../domain/closing.js';
import { yearEnd, type ProposedVoucher, type YearEndInput } from '../domain/yearend.js';
import type { LedgerPort, LedgerRef } from '../ledger/port.js';
import { ConflictError, NotAllowedError } from './invoices.js';

export const YearEndInputs = z.object({
  accruals: z.array(z.object({
    kind: z.enum(['prepaid_cost', 'accrued_cost', 'accrued_income', 'prepaid_income']),
    account: z.number().int().min(3000).max(8799),
    amountOre: z.number().int().positive().max(100_000_000_000),
    text: z.string().trim().min(1).max(80),
  })).max(50),
  lossCarryForwardOre: z.number().int().min(0).max(100_000_000_000),
  govRatePct: z.number().min(0).max(20).nullable(),
  fundAllocation: z.union([z.literal('max'), z.number().int().min(0)]),
  depreciate: z.boolean(),
});
export type YearEndInputs = z.infer<typeof YearEndInputs>;
const DEFAULT_INPUTS: YearEndInputs = { accruals: [], lossCarryForwardOre: 0, govRatePct: null, fundAllocation: 'max', depreciate: true };

/** Hur färsk kopian måste vara för att bokslutet ska få bokföras. */
const FRESH_MINUTES = 120;

export interface YearRow { year_id: string; from: string; to: string }

export async function loadYear(tx: Tx, y: YearRow) {
  const accounts = (await tx.query('SELECT number, name, ib_ore FROM ledger_accounts WHERE year_id = $1', [y.year_id])).rows
    .map((a): AccountInfo => ({ number: a.number, name: a.name, ibOre: a.ib_ore == null ? null : Number(a.ib_ore) }));
  const rows = (await tx.query(
    `SELECT v.external_id, to_char(v.voucher_date,'YYYY-MM-DD') AS d, r.account, r.debit_ore, r.credit_ore
     FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id WHERE v.year_id = $1`, [y.year_id])).rows
    .map((r): LedgerEntry => ({ voucher: r.external_id, date: r.d, account: r.account, debitOre: Number(r.debit_ore), creditOre: Number(r.credit_ore) }));
  return { accounts, rows };
}

export async function yearEndState(tx: Tx, clientId: string, yearId: string | undefined, today: string) {
  const years = (await tx.query(
    `SELECT y.year_id, to_char(y.from_date,'YYYY-MM-DD') AS from, to_char(y.to_date,'YYYY-MM-DD') AS to,
       EXISTS (SELECT 1 FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id WHERE v.year_id = y.year_id AND r.account IN (8910, 8999)) AS closed
     FROM ledger_years y ORDER BY y.from_date DESC`)).rows as Array<YearRow & { closed: boolean }>;
  if (!years.length) return null;
  // Utan val: det senaste avslutade året som saknar bokslut, annars innevarande år.
  const pick = yearId ? years.find((y) => y.year_id === yearId)
    : years.find((y) => y.to < today && !y.closed) ?? years.find((y) => y.from <= today && y.to >= today) ?? years[0];
  if (!pick) throw new NotAllowedError('Räkenskapsåret finns inte i Boks kopia');
  const draft = (await tx.query('SELECT inputs, updated_by, updated_at FROM year_end_drafts WHERE year_id = $1', [pick.year_id])).rows[0] ?? null;
  const posting = (await tx.query('SELECT id, vouchers, refs, status, error, started_by, started_at, finished_at FROM year_end_postings WHERE year_id = $1', [pick.year_id])).rows[0] ?? null;
  const synced = (await tx.query("SELECT max(finished_at) AS at FROM ledger_syncs WHERE status = 'done'")).rows[0].at as Date | null;
  const series = (await tx.query('SELECT receipt_series FROM clients WHERE id = $1', [clientId])).rows[0].receipt_series as string;
  const data = await loadYear(tx, pick);
  const inputs: YearEndInputs = draft ? { ...DEFAULT_INPUTS, ...draft.inputs } : DEFAULT_INPUTS;
  const input: YearEndInput = { year: { from: pick.from, to: pick.to }, ...data, ...inputs };
  return { years: years.map(({ year_id, from, to, closed }) => ({ id: year_id, from, to, closed })), year: pick, inputs, draft, posting, synced, series, data, result: yearEnd(input) };
}

export async function yearEndStatus(db: Db, clientId: string, yearId?: string, today = new Date().toISOString().slice(0, 10)) {
  const s = await withClients(db, [clientId], (tx) => yearEndState(tx, clientId, yearId, today));
  if (!s) return { years: [], year: null };
  const phase = s.posting?.status === 'done' || s.result.done ? 'done' : s.year.to < today ? 'ready' : 'preview';
  return {
    years: s.years, year: { id: s.year.year_id, from: s.year.from, to: s.year.to }, phase,
    inputs: s.inputs, updatedBy: s.draft?.updated_by ?? null, updatedAt: s.draft?.updated_at ?? null,
    posting: s.posting && { status: s.posting.status, error: s.posting.error, startedBy: s.posting.started_by, finishedAt: s.posting.finished_at, refs: s.posting.refs },
    syncedAt: s.synced, ...s.result,
  };
}

export async function saveYearEndDraft(db: Db, actor: string, clientId: string, yearId: string, body: unknown) {
  const inputs = YearEndInputs.parse(body);
  await withClients(db, [clientId], async (tx) => {
    const y = (await tx.query('SELECT 1 FROM ledger_years WHERE year_id = $1', [yearId])).rowCount;
    if (!y) throw new NotAllowedError('Räkenskapsåret finns inte i Boks kopia');
    const p = (await tx.query('SELECT id, status, refs FROM year_end_postings WHERE year_id = $1', [yearId])).rows[0];
    // Ett misslyckat försök där inget skapades i Fortnox får göras om med ändrat underlag.
    if (p && p.status === 'failed' && (p.refs as unknown[]).every((r) => !r)) await tx.query('DELETE FROM year_end_postings WHERE id = $1', [p.id]);
    else if (p) throw new ConflictError('Bokslutet är redan påbörjat i Fortnox och kan inte ändras här');
    await tx.query(
      `INSERT INTO year_end_drafts (client_id, year_id, inputs, updated_by) VALUES ($1,$2,$3,$4)
       ON CONFLICT (client_id, year_id) DO UPDATE SET inputs = EXCLUDED.inputs, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [clientId, yearId, JSON.stringify(inputs), actor]);
  });
}

const marker = (postingId: string, i: number) => `bokslut-${postingId.slice(0, 8)}-${i + 1}`;
const refText = (r: LedgerRef) => (r.kind === 'voucher' ? `${r.series}${r.number}` : '');

/**
 * Bokför bokslutsverifikationerna i Fortnox. Förslaget fryses i första försöket. Ett nytt försök
 * efter ett fel skickar exakt samma verifikationer och letar först efter dem via vårt id.
 */
export async function postYearEnd(db: Db, ledger: LedgerPort, actor: string, clientId: string, yearId: string, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const { posting, series, to } = await withClients(db, [clientId], async (tx) => {
    const s = await yearEndState(tx, clientId, yearId, today);
    if (!s) throw new NotAllowedError('Hämta bokföringen först');
    if (s.year.to >= today) throw new NotAllowedError(`Räkenskapsåret slutar ${s.year.to}. Bokslutet kan bokföras först efter det.`);
    const existing = (await tx.query('SELECT id, vouchers, refs, status, started_at FROM year_end_postings WHERE year_id = $1 FOR UPDATE', [yearId])).rows[0];
    if (existing?.status === 'done') throw new ConflictError('Bokslutet är redan bokfört');
    if (existing?.status === 'booking' && now.getTime() - new Date(existing.started_at).getTime() < 10 * 60_000) throw new ConflictError('Bokslutet bokförs just nu');
    if (existing) {
      await tx.query("UPDATE year_end_postings SET status = 'booking', error = NULL, started_by = $2, started_at = now() WHERE id = $1", [existing.id, actor]);
      return { posting: existing as { id: string; vouchers: ProposedVoucher[]; refs: Array<string | null> }, series: s.series, to: s.year.to };
    }
    if (s.result.done) throw new NotAllowedError('Bokslutet för året är redan gjort i Fortnox');
    if (s.result.needs.length) throw new NotAllowedError(s.result.needs[0]!);
    if (!s.synced || now.getTime() - s.synced.getTime() > FRESH_MINUTES * 60_000) {
      throw new NotAllowedError('Hämta bokföringen igen först, så att bokslutet räknas på det som finns i Fortnox nu.');
    }
    if (!s.result.vouchers.length) throw new NotAllowedError('Det finns inget att bokföra');
    const p = (await tx.query('INSERT INTO year_end_postings (client_id, year_id, vouchers, refs, started_by) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [clientId, yearId, JSON.stringify(s.result.vouchers), JSON.stringify(s.result.vouchers.map(() => null)), actor])).rows[0];
    return { posting: { id: p.id as string, vouchers: s.result.vouchers, refs: s.result.vouchers.map(() => null) }, series: s.series, to: s.year.to };
  });

  const refs = [...posting.refs];
  try {
    const locked = await ledger.lockedThrough();
    if (locked && locked >= to) throw new NotAllowedError(`Perioden är låst i Fortnox till och med ${locked}. Lås upp den för att bokföra bokslutet.`);
    for (const [i, v] of posting.vouchers.entries()) {
      if (refs[i]) continue;
      const p = { series, transactionDate: v.date, description: v.description, lines: v.lines };
      const ref = (await ledger.findVoucher(p, marker(posting.id, i))) ?? (await ledger.createVoucher(p, marker(posting.id, i)));
      refs[i] = refText(ref);
      await withClients(db, [clientId], (tx) => tx.query('UPDATE year_end_postings SET refs = $2 WHERE id = $1', [posting.id, JSON.stringify(refs)]));
    }
    await withClients(db, [clientId], (tx) => tx.query("UPDATE year_end_postings SET status = 'done', finished_at = now() WHERE id = $1", [posting.id]));
    return { status: 'done' as const, refs };
  } catch (e) {
    const msg = String((e as Error).message).slice(0, 500);
    await withClients(db, [clientId], (tx) => tx.query("UPDATE year_end_postings SET status = 'failed', error = $2, finished_at = now() WHERE id = $1", [posting.id, msg]));
    if (e instanceof NotAllowedError) throw e;
    return { status: 'failed' as const, refs, error: msg };
  }
}
