/**
 * Lön eller utdelning: gränsbeloppet för nästa utdelning och den lön i år som ger mest efter skatt,
 * räknat på Boks kopia av huvudboken och årsredovisningen.
 */
import { z } from 'zod';
import { withClients, type Db } from '../db/pool.js';
import { IBB, limit, salaryPlan, type OwnerInputs } from '../domain/owner.js';
import { annualReport } from './annual.js';
import { loadYear, yearEndState } from './yearend.js';

export const OwnerInputsSchema = z.object({
  ownershipPct: z.number().min(0.01).max(100),
  savedOre: z.number().int().min(0).max(100_000_000_000),
  interestSpaceOre: z.number().int().min(0).max(100_000_000_000),
  municipalPct: z.number().min(25).max(40),
  breakpointOre: z.number().int().min(0).max(1_000_000_000),
  profitOre: z.number().int().min(-100_000_000_000).max(100_000_000_000).nullable(),
  needNetOre: z.number().int().min(0).max(100_000_000_000).nullable(),
});
/** Brytpunkten är ett ungefärligt värde för 2026 och ska kontrolleras. Kommunalskatten är ett snitt. */
const DEFAULTS: OwnerInputs = { ownershipPct: 100, savedOre: 0, interestSpaceOre: 0, municipalPct: 32.4, breakpointOre: 66_000_000, profitOre: null, needNetOre: null };

const isSalary = (a: number) => a >= 7000 && a <= 7299;
const isOwnerSalary = (a: number) => a >= 7220 && a <= 7229;
const isPayrollCost = (a: number) => a >= 7000 && a <= 7699;

export async function ownerAdvice(db: Db, clientId: string, today = new Date().toISOString().slice(0, 10)) {
  const base = await withClients(db, [clientId], async (tx) => {
    const row = (await tx.query('SELECT inputs, updated_by, updated_at FROM owner_tax_inputs')).rows[0];
    const inputs: OwnerInputs = row ? { ...DEFAULTS, ...row.inputs } : DEFAULTS;
    const years = (await tx.query(`SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years ORDER BY from_date DESC`)).rows;
    const cur = years.find((y) => y.from <= today && y.to >= today);
    if (!cur) return { inputs, row, cur: null } as const;
    const prev = years.find((y) => y.to < cur.from) ?? null;
    const curData = await loadYear(tx, cur);
    const prevData = prev ? await loadYear(tx, prev) : null;
    const ye = await yearEndState(tx, clientId, cur.year_id, today);
    return { inputs, row, cur, prev, curData, prevData, ye } as const;
  });
  if (!base.cur) return { inputs: base.inputs, year: null };
  const { inputs, cur, prev, prevData, ye } = base;
  const curData = base.curData!;
  const sum = (rows: Array<{ account: number; debitOre: number; creditOre: number; date: string }>, f: (a: number) => boolean, until = '9999') =>
    rows.filter((r) => f(r.account) && r.date <= until).reduce((s, r) => s + r.debitOre - r.creditOre, 0);

  const yearNo = Number(cur.to.slice(0, 4));
  const salariesCur = sum(curData.rows, isSalary);
  const ownSalaryCur = sum(curData.rows, isOwnerSalary) || salariesCur;
  const salariesPrev = prevData ? sum(prevData.rows, isSalary) : 0;
  const ownSalaryPrev = prevData ? (sum(prevData.rows, isOwnerSalary) || salariesPrev) : 0;

  // Resultatet före ägarens lön: årets resultat före bokslutsdispositioner plus lönekostnaderna.
  const elapsed = Math.min(12, (Number(today.slice(0, 4)) - Number(cur.from.slice(0, 4))) * 12 + Number(today.slice(5, 7)) - Number(cur.from.slice(5, 7)) + 1);
  const ytd = ye!.result.figures.resultBeforeDispOre + sum(curData.rows, isPayrollCost);
  const forecast = elapsed >= 11 ? ytd : Math.round((ytd * 12) / Math.max(elapsed, 1));
  const profit = inputs.profitOre ?? forecast;

  // Nästa utdelning: före halvårsskiftet den på förra årets vinst, därefter den på årets vinst nästa år.
  const nextDividendYear = Number(today.slice(5, 7)) <= 6 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) + 1;
  const basisYear = nextDividendYear - 1;
  const basis = basisYear === yearNo ? cur : prev && Number(prev.to.slice(0, 4)) === basisYear ? prev : null;
  const missingRules = [nextDividendYear - 1, yearNo, yearNo - 1].filter((y) => !IBB[y]);
  const warnings: string[] = [];
  if (missingRules.length) warnings.push(`Inkomstbasbeloppet för ${missingRules.join(' och ')} saknas i Boks regeltabell.`);

  let next = null;
  if (basis && !missingRules.length) {
    const salaries = basis === cur ? salariesCur : salariesPrev;
    const own = basis === cur ? ownSalaryCur : ownSalaryPrev;
    const lim = limit(nextDividendYear, { ownershipPct: inputs.ownershipPct, salariesPrevOre: salaries, ownSalaryPrevOre: own, savedOre: inputs.savedOre, interestSpaceOre: inputs.interestSpaceOre });
    const ar = await annualReport(db, clientId, basis.year_id, today);
    const free = ar.year ? ar.disposition!.availableOre : 0;
    const bank = basis === cur
      ? (curData.accounts.filter((a) => a.number >= 1900 && a.number <= 1999).reduce((s, a) => s + (a.ibOre ?? 0), 0) + sum(curData.rows, (a) => a >= 1900 && a <= 1999, today))
      : null;
    const suggested = Math.max(0, Math.min(lim.totalOre, Math.round(free * (inputs.ownershipPct / 100))));
    next = { dividendYear: nextDividendYear, basisYear, basisYearId: basis.year_id, limit: lim, salariesOre: salaries, ownSalaryOre: own, freeEquityOre: free,
      draft: ar.year ? ar.draft : true, plannedDividendOre: ar.year ? ar.inputs!.dividendOre : 0, suggestedOre: suggested, bankOre: bank,
      netOre: suggested - Math.round(suggested * 0.2) };
    if (free < lim.totalOre) warnings.push(`Det fria egna kapitalet (${Math.round(free / 100).toLocaleString('sv-SE')} kr) räcker inte till hela gränsbeloppet. Det som inte delas ut sparas till nästa år.`);
  }
  const plan = missingRules.length ? null : salaryPlan(yearNo, profit, inputs);
  if (elapsed >= 11 && plan?.recommended?.salaryOre && plan.recommended.salaryOre > ownSalaryCur) {
    warnings.push(`Året är snart slut. Lön som ska räknas för ${yearNo} måste betalas ut senast ${cur.to} och redovisas i arbetsgivardeklarationen.`);
  }
  if (inputs.ownershipPct < 100) warnings.push('Med fler delägare fördelas grundbeloppet och löneunderlaget efter ägarandel. Utdelning görs till alla ägare efter andel.');
  return {
    inputs, updatedBy: base.row?.updated_by ?? null, updatedAt: base.row?.updated_at ?? null,
    year: { id: cur.year_id, from: cur.from, to: cur.to }, salariesOre: salariesCur, ownSalaryOre: ownSalaryCur,
    profit: { ore: profit, ytdOre: ytd, forecastOre: forecast, monthsElapsed: elapsed, manual: inputs.profitOre != null },
    next, plan, warnings, ibb: IBB,
  };
}

export async function saveOwnerInputs(db: Db, actor: string, clientId: string, body: unknown) {
  const inputs = OwnerInputsSchema.parse(body);
  await withClients(db, [clientId], (tx) => tx.query(
    `INSERT INTO owner_tax_inputs (client_id, inputs, updated_by) VALUES ($1,$2,$3)
     ON CONFLICT (client_id) DO UPDATE SET inputs = EXCLUDED.inputs, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [clientId, JSON.stringify(inputs), actor]));
}
