/**
 * Årsredovisning enligt K2 och underlag till INK2 för ett räkenskapsår i Boks kopia av huvudboken.
 * Är bokslutet inte bokfört än räknas det föreslagna bokslutet med, och dokumentet märks som utkast.
 */
import { z } from 'zod';
import { withClients, type Db } from '../db/pool.js';
import type { LedgerEntry } from '../domain/closing.js';
import { balanceSheet, closingBalances, disposition, fixedAssetNote, incomeStatement, ink2r, ink2s, openingBalances, solidity } from '../domain/annual.js';
import { NON_DEDUCTIBLE, TAX_FREE } from '../domain/yearend.js';
import { NotAllowedError } from './invoices.js';
import { loadYear, yearEndState } from './yearend.js';

export const AnnualInputs = z.object({
  description: z.string().trim().max(2000),
  seat: z.string().trim().max(80),
  events: z.string().trim().max(2000),
  employees: z.number().int().min(0).max(100_000).nullable(),
  dividendOre: z.number().int().min(0).max(100_000_000_000),
  signers: z.array(z.object({ name: z.string().trim().min(1).max(80), role: z.string().trim().max(60) })).max(10),
  signPlace: z.string().trim().max(80),
});
export type AnnualInputs = z.infer<typeof AnnualInputs>;
const DEFAULTS: AnnualInputs = { description: '', seat: '', events: '', employees: null, dividendOre: 0, signers: [], signPlace: '' };

const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

export async function annualReport(db: Db, clientId: string, yearId?: string, today = new Date().toISOString().slice(0, 10)) {
  return withClients(db, [clientId], async (tx) => {
    const years = (await tx.query(`SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years ORDER BY from_date DESC`)).rows;
    if (!years.length) return { year: null, years: [] };
    // Utan val: det senaste avslutade året.
    const id = yearId ?? (years.find((y) => y.to < today) ?? years[0]).year_id;
    const s = await yearEndState(tx, clientId, id, today);
    if (!s) throw new NotAllowedError('Räkenskapsåret finns inte i Boks kopia');
    const client = (await tx.query('SELECT name, orgnr FROM clients WHERE id = $1', [clientId])).rows[0];
    const draft = (await tx.query('SELECT inputs, updated_by, updated_at FROM annual_report_drafts WHERE year_id = $1', [id])).rows[0] ?? null;
    const inputs: AnnualInputs = draft ? { ...DEFAULTS, ...draft.inputs } : DEFAULTS;
    const sru = new Map((await tx.query('SELECT number, sru FROM ledger_accounts WHERE year_id = $1', [id])).rows.map((r) => [r.number as number, r.sru as string | null]));

    // Bokslutet som inte är bokfört än räknas med.
    const bookedYearEnd = s.result.done || s.posting?.status === 'done';
    const proposed: LedgerEntry[] = bookedYearEnd ? [] : s.result.vouchers.flatMap((v) => v.lines.map((l) => ({ voucher: v.key, date: v.date, ...l })));
    const rows = [...s.data.rows, ...proposed];
    const cur = closingBalances(s.data.accounts, rows);

    const prevYear = years.find((y) => y.to === dayBefore(s.year.from));
    const prevData = prevYear ? await loadYear(tx, prevYear) : null;
    const prevHasRows = !!prevData?.rows.length;
    const prev = prevHasRows ? closingBalances(prevData!.accounts, prevData!.rows) : null;
    const opening = openingBalances(s.data.accounts);

    const rr = incomeStatement(cur, prev);
    const result = rr.at(-1)!;
    const br = balanceSheet(cur, prev ?? (opening.size ? opening : null), { cur: result.cur, prev: result.prev });
    const equityCur = br.equity.bound + br.equity.retained + br.equity.result;
    const sumOf = (m: Map<number, number>, f: (a: number) => boolean) => [...m].filter(([a]) => f(a)).reduce((x, [, v]) => x + v, 0);
    const overview = [
      { year: `${s.year.from.slice(0, 4)}`, revenueOre: -sumOf(cur, (a) => a >= 3000 && a <= 3799), afterFinOre: -sumOf(cur, (a) => a >= 3000 && a <= 8799), solidityPct: solidity(cur, equityCur) },
      ...(prev && br.equityPrev ? [{ year: `${prevYear!.from.slice(0, 4)}`, revenueOre: -sumOf(prev, (a) => a >= 3000 && a <= 3799), afterFinOre: -sumOf(prev, (a) => a >= 3000 && a <= 8799),
        solidityPct: solidity(prev, br.equityPrev.bound + br.equityPrev.retained + br.equityPrev.result) }] : []),
    ];
    const assetsNote = fixedAssetNote(s.data.accounts, rows, 1200, 1299, 0);
    const disp = disposition(br.equity.retained + br.equity.result, inputs.dividendOre);

    const tax = sumOf(cur, (a) => a >= 8900 && a <= 8989);
    const ink2 = ink2s({
      resultOre: result.cur, taxOre: tax,
      nonDeductibleOre: sumOf(cur, (a) => NON_DEDUCTIBLE.has(a)), taxFreeOre: -sumOf(cur, (a) => TAX_FREE.has(a)),
      schablonOre: s.result.figures.schablonOre, lossOre: s.inputs.lossCarryForwardOre,
    });
    const r = ink2r(s.data.accounts.map((a) => ({ ...a, sru: sru.get(a.number) ?? null })), cur);

    const warnings: string[] = [];
    if (!bookedYearEnd) warnings.push(s.year.to >= today
      ? 'Räkenskapsåret pågår. Siffrorna är ett utkast med det föreslagna bokslutet.'
      : 'Bokslutet är inte bokfört i Fortnox. Siffrorna räknar med det föreslagna bokslutet under Bokslut.');
    if (br.totalAssets.cur !== br.totalLiabilities.cur) warnings.push(`Balansräkningen går inte jämnt ut: skillnad ${Math.round((br.totalAssets.cur - br.totalLiabilities.cur) / 100)} kr. Kontrollera de ingående balanserna under Avstämning.`);
    if (!inputs.description) warnings.push('Beskriv verksamheten i förvaltningsberättelsen.');
    if (!inputs.seat) warnings.push('Ange styrelsens säte (kommunen).');
    if (inputs.employees == null) warnings.push('Ange medelantalet anställda. Noten krävs även om det är noll.');
    if (!inputs.signers.length) warnings.push('Lägg till styrelsen, som skriver under.');
    if (disp.error) warnings.push(disp.error);
    if (r.missing.length) warnings.push(`${r.missing.length} konton saknar SRU-kod i Fortnox (${r.missing.slice(0, 6).join(', ')}${r.missing.length > 6 ? ' …' : ''}). Ange dem i kontoplanen, annars saknas de i INK2R.`);
    if (s.result.needs.length && !bookedYearEnd) warnings.push(s.result.needs[0]!);

    return {
      years: years.map((y) => ({ id: y.year_id, from: y.from, to: y.to })),
      year: { id, from: s.year.from, to: s.year.to }, prevYear: prevYear ? { from: prevYear.from, to: prevYear.to, hasRows: prevHasRows } : null,
      company: { name: client.name, orgnr: client.orgnr },
      draft: !bookedYearEnd, inputs, updatedBy: draft?.updated_by ?? null, updatedAt: draft?.updated_at ?? null,
      incomeStatement: rr, balanceSheet: br, overview, assetsNote, disposition: disp,
      ink2: { s: ink2.fields, page1: ink2.page1, r: r.fields, missingSru: r.missing },
      warnings,
    };
  });
}

export async function saveAnnualDraft(db: Db, actor: string, clientId: string, yearId: string, body: unknown) {
  const inputs = AnnualInputs.parse(body);
  await withClients(db, [clientId], async (tx) => {
    if (!(await tx.query('SELECT 1 FROM ledger_years WHERE year_id = $1', [yearId])).rowCount) throw new NotAllowedError('Räkenskapsåret finns inte i Boks kopia');
    await tx.query(
      `INSERT INTO annual_report_drafts (client_id, year_id, inputs, updated_by) VALUES ($1,$2,$3,$4)
       ON CONFLICT (client_id, year_id) DO UPDATE SET inputs = EXCLUDED.inputs, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [clientId, yearId, JSON.stringify(inputs), actor]);
  });
}
