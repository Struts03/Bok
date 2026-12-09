/**
 * Lön: skatteavdrag, arbetsgivaravgifter, verifikation och arbetsgivardeklaration (AGI) per månad.
 * Rena funktioner. Belopp i öre; skatt och avgifter i hela kronor, avrundat nedåt.
 *
 * VERIFIERA mot Skatteverket (skatteverket.se gick inte att nå när detta skrevs):
 * avgiftssatserna i FEE och rutnumren i AGI_FIELDS.
 */
import { monthlyDue } from './taxaccount.js';

export const FEE = {
  full: 0.3142, // arbetsgivaravgifter
  pensionOnly: 0.1021, // ålderspensionsavgift, för den som fyllt 66 vid årets ingång
  none: 0, // född 1937 eller tidigare
};

/** Rutor i arbetsgivardeklarationen. VERIFIERA mot årets blankett. */
export const AGI_FIELDS = { personnummer: '215', spec: '570', grossSalary: '011', taxDeducted: '001', sumFees: '487', sumTax: '497' };

export const SALARY_ACCOUNT = { owner: 7220, employee: 7210 };
export const FEE_EXPENSE = 7510;
export const FEE_LIABILITY = 2731;
export const TAX_LIABILITY = 2710;

/** "19850412-1234", "198504121234" eller "850412-1234" → "198504121234", om kontrollsiffran stämmer. */
export function normalizePnr(s: string): string | null {
  const d = s.replace(/[\s-+]/g, '');
  let full: string;
  if (/^\d{12}$/.test(d)) full = d;
  else if (/^\d{10}$/.test(d)) {
    const yy = Number(d.slice(0, 2));
    const now = new Date().getUTCFullYear() % 100;
    full = `${yy > now ? 19 : 20}${d}`;
  } else return null;
  const ten = full.slice(2);
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = Number(ten[i]) * (i % 2 === 0 ? 2 : 1);
    if (n > 9) n -= 9;
    sum += n;
  }
  if ((10 - (sum % 10)) % 10 !== Number(ten[9])) return null;
  const mm = Number(full.slice(4, 6));
  const dd = Number(full.slice(6, 8)) % 60; // samordningsnummer: dag + 60
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  return full;
}

export const maskPnr = (p: string) => `${p.slice(0, 8)}-****`;

/** Avgiftssats för året, efter födelseår. */
export function feeRate(birthYear: number, year: number): { rate: number; label: string; warning?: string } {
  if (birthYear <= 1937) return { rate: FEE.none, label: 'Ingen avgift (född 1937 eller tidigare)' };
  if (birthYear <= year - 67) return { rate: FEE.pensionOnly, label: 'Endast ålderspensionsavgift 10,21 %' };
  const age = year - birthYear;
  if (age >= 18 && age <= 23) return { rate: FEE.full, label: 'Full avgift 31,42 %', warning: 'Unga anställda kan ha tillfälligt nedsatt avgift. Kontrollera hos Skatteverket.' };
  return { rate: FEE.full, label: 'Full avgift 31,42 %' };
}

const kr = (ore: number) => Math.floor(ore / 100) * 100;

export interface Employee { id: string; name: string; pnr: string; isOwner: boolean; monthlySalaryOre: number; taxPct: number; taxOre: number | null }
export interface PayLine { employeeId: string; name: string; pnr: string; isOwner: boolean; grossOre: number; taxOre: number; netOre: number; feeRate: number; feeOre: number; warning?: string }

/** Skatt: ett fast belopp ur skattetabellen gäller bara månadslönen; annars procentsatsen. */
export function defaultTax(e: Employee, grossOre: number) {
  if (e.taxOre != null && grossOre === e.monthlySalaryOre) return e.taxOre;
  return kr(Math.round((grossOre * e.taxPct) / 100));
}

export function payLine(e: Employee, grossOre: number, taxOre: number, year: number): PayLine {
  const f = feeRate(Number(e.pnr.slice(0, 4)), year);
  const g = kr(grossOre);
  const t = kr(Math.min(taxOre, g));
  return { employeeId: e.id, name: e.name, pnr: e.pnr, isOwner: e.isOwner, grossOre: g, taxOre: t, netOre: g - t, feeRate: f.rate, feeOre: kr(Math.round(g * f.rate)), warning: f.warning };
}

/** En verifikation för månadens lön, på utbetalningsdagen. */
export function payrollVoucher(period: string, payDate: string, lines: PayLine[], bankAccount: number) {
  const sum = (f: (l: PayLine) => number, pred: (l: PayLine) => boolean = () => true) => lines.filter(pred).reduce((s, l) => s + f(l), 0);
  const rows = [
    { account: SALARY_ACCOUNT.owner, debitOre: sum((l) => l.grossOre, (l) => l.isOwner), creditOre: 0 },
    { account: SALARY_ACCOUNT.employee, debitOre: sum((l) => l.grossOre, (l) => !l.isOwner), creditOre: 0 },
    { account: FEE_EXPENSE, debitOre: sum((l) => l.feeOre), creditOre: 0 },
    { account: TAX_LIABILITY, debitOre: 0, creditOre: sum((l) => l.taxOre) },
    { account: FEE_LIABILITY, debitOre: 0, creditOre: sum((l) => l.feeOre) },
    { account: bankAccount, debitOre: 0, creditOre: sum((l) => l.netOre) },
  ].filter((r) => r.debitOre || r.creditOre);
  return { date: payDate, description: `Lön ${period}`, lines: rows };
}

/** Arbetsgivardeklarationen för månaden, med sista dag för deklaration och betalning. */
export function agi(period: string, lines: PayLine[]) {
  const individuals = lines.map((l, i) => ({
    name: l.name, pnr: l.pnr, spec: i + 1,
    fields: { [AGI_FIELDS.personnummer]: l.pnr, [AGI_FIELDS.spec]: String(i + 1), [AGI_FIELDS.grossSalary]: l.grossOre, [AGI_FIELDS.taxDeducted]: l.taxOre },
  }));
  const feesOre = lines.reduce((s, l) => s + l.feeOre, 0);
  const taxOre = lines.reduce((s, l) => s + l.taxOre, 0);
  return { period, due: monthlyDue(period), individuals, feesOre, taxOre, toPayOre: feesOre + taxOre,
    main: { [AGI_FIELDS.sumFees]: feesOre, [AGI_FIELDS.sumTax]: taxOre } };
}
