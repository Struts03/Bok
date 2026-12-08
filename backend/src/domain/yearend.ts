/**
 * Bokslutet för ett aktiebolag enligt K2, som en redovisningskonsult gör det: avskrivningar,
 * periodiseringar, periodiseringsfond, bolagsskatt och årets resultat. Allt här är rena
 * funktioner över Boks kopia av huvudboken. Resultatet är förslag på verifikationer som
 * bokförs i Fortnox först när någon trycker på knappen.
 *
 * Skatteberäkningen följer inkomstskattelagen i förenklad form: ej avdragsgilla kostnader läggs
 * tillbaka, skattefria intäkter dras av, schablonintäkt på periodiseringsfonder, förlustavdrag,
 * avsättning till periodiseringsfond med högst 25 %, överskottet avrundat nedåt till hela hundratal
 * kronor och 20,6 % skatt. Det som INK2 kräver utöver det (t.ex. koncernbidrag, värdepapper och
 * räntebegränsning) räknas inte, och då varnar Bok.
 */
import type { VoucherLine } from './types.js';
import { CORPORATE_TAX, type AccountInfo, type LedgerEntry } from './closing.js';

/** Avsättning till periodiseringsfond: högst 25 % av överskottet före avsättningen. */
export const FUND_SHARE = 0.25;
/** En periodiseringsfond ska återföras senast det sjätte beskattningsåret efter avsättningen. */
export const FUND_YEARS = 6;
/** K2: inventarier skrivs av linjärt. Fem år är det vanliga för inventarier och datorer. */
export const DEFAULT_LIFE_YEARS = 5;
/** Lägsta ränta i schablonintäkten på periodiseringsfonder, i procent. */
export const MIN_GOV_RATE = 0.5;

/** Anläggningskonton enligt BAS: tillgång, ackumulerade avskrivningar och avskrivningskonto. */
export const ASSET_GROUPS = [
  { from: 1210, to: 1218, acc: 1219, cost: 7831, name: 'Maskiner' },
  { from: 1220, to: 1228, acc: 1229, cost: 7832, name: 'Inventarier' },
  { from: 1230, to: 1238, acc: 1239, cost: 7833, name: 'Installationer' },
  { from: 1240, to: 1248, acc: 1249, cost: 7834, name: 'Bilar och transportmedel' },
  { from: 1250, to: 1258, acc: 1259, cost: 7835, name: 'Datorer' },
] as const;

/** Kostnader som inte är avdragsgilla enligt BAS kontonamn ("ej avdragsgill"). */
export const NON_DEDUCTIBLE = new Map<number, string>([
  [6072, 'Representation, ej avdragsgill'],
  [6982, 'Föreningsavgifter, ej avdragsgilla'],
  [6992, 'Övriga externa kostnader, ej avdragsgilla'],
  [6993, 'Lämnade bidrag och gåvor'],
  [7622, 'Sjuk- och hälsovård, ej avdragsgill'],
  [7632, 'Personalrepresentation, ej avdragsgill'],
  [8423, 'Räntekostnader för skatter och avgifter'],
]);
/** Intäkter som inte är skattepliktiga, t.ex. ränta på skattekontot. */
export const TAX_FREE = new Map<number, string>([[8314, 'Skattefria ränteintäkter']]);

export type AccrualKind = 'prepaid_cost' | 'accrued_cost' | 'accrued_income' | 'prepaid_income';
/** En periodisering som användaren lagt in: en kostnad eller intäkt som hör till ett annat år. */
export interface Accrual { kind: AccrualKind; account: number; amountOre: number; text: string }

export const ACCRUAL_TEXT: Record<AccrualKind, string> = {
  prepaid_cost: 'Förutbetald kostnad',
  accrued_cost: 'Upplupen kostnad',
  accrued_income: 'Upplupen intäkt',
  prepaid_income: 'Förutbetald intäkt',
};

export interface YearEndInput {
  year: { from: string; to: string };
  accounts: AccountInfo[];
  /** Årets rader. */
  rows: LedgerEntry[];
  accruals: Accrual[];
  /** Outnyttjat underskott från föregående år, i öre (positivt). */
  lossCarryForwardOre: number;
  /** Statslåneräntan den 30 november året före beskattningsåret, i procent. Behövs bara om det finns fonder. */
  govRatePct: number | null;
  /** Önskad avsättning till periodiseringsfond i öre, eller 'max'. */
  fundAllocation: number | 'max';
  /** Avskrivningar enligt plan, eller inga (t.ex. om de redan bokats på annat sätt). */
  depreciate: boolean;
}

export interface ProposedVoucher { key: string; description: string; date: string; lines: VoucherLine[] }
export interface TaxLine { label: string; ore: number; note?: string; total?: boolean }

const sumWhere = (rows: LedgerEntry[], f: (a: number) => boolean) => rows.filter((r) => f(r.account)).reduce((s, r) => s + r.debitOre - r.creditOre, 0);
const monthsLeft = (date: string, yearTo: string) => {
  const [y, m] = [Number(date.slice(0, 4)), Number(date.slice(5, 7))];
  const [ty, tm] = [Number(yearTo.slice(0, 4)), Number(yearTo.slice(5, 7))];
  return Math.max(0, Math.min(12, (ty - y) * 12 + tm - m + 1));
};
const floorKr = (ore: number) => Math.floor(ore / 100) * 100;

/** BAS: periodiseringsfond avsatt beskattningsår 2026 ligger på 2126, osv. Konton 2111–2149. VERIFIERA mot kontoplanen i Fortnox. */
export const fundAccount = (taxYear: number) => 2100 + (taxYear - 2000);
export const fundYear = (account: number) => (account >= 2111 && account <= 2149 ? 2000 + (account - 2100) : null);

/** Avskrivning enligt plan per tillgångsgrupp. Ingående anskaffningsvärde skrivs av ett helt år, årets köp från köpmånaden. */
export function depreciation(i: Pick<YearEndInput, 'year' | 'accounts' | 'rows'>, lifeYears = DEFAULT_LIFE_YEARS) {
  return ASSET_GROUPS.flatMap((g) => {
    const inGroup = (a: number) => a >= g.from && a <= g.to;
    const ibCost = i.accounts.filter((a) => inGroup(a.number)).reduce((s, a) => s + (a.ibOre ?? 0), 0);
    const ibAcc = i.accounts.find((a) => a.number === g.acc)?.ibOre ?? 0;
    const buys = i.rows.filter((r) => inGroup(r.account) && r.debitOre > 0);
    const sold = i.rows.filter((r) => inGroup(r.account)).reduce((s, r) => s + r.creditOre, 0);
    const booked = sumWhere(i.rows, (a) => a === g.cost);
    const accRows = sumWhere(i.rows, (a) => a === g.acc);
    const cost = ibCost + buys.reduce((s, r) => s + r.debitOre, 0) - sold;
    if (cost <= 0 && ibAcc === 0) return [];
    const bookValue = cost + ibAcc + accRows;
    const planned = Math.round(ibCost / lifeYears) + buys.reduce((s, r) => s + Math.round((r.debitOre * monthsLeft(r.date, i.year.to)) / (12 * lifeYears)), 0);
    // Är avskrivningar redan bokade under året (t.ex. månadsvis) föreslås bara det som saknas.
    const amount = Math.max(0, Math.min(bookValue, floorKr(planned - booked)));
    return [{ ...g, costOre: cost, bookValueOre: bookValue, bookedOre: booked, plannedOre: planned, depreciationOre: amount }];
  });
}

export function accrualLines(a: Accrual): VoucherLine[] {
  const x = a.amountOre;
  switch (a.kind) {
    case 'prepaid_cost': return [{ account: 1790, debitOre: x, creditOre: 0 }, { account: a.account, debitOre: 0, creditOre: x }];
    case 'accrued_cost': return [{ account: a.account, debitOre: x, creditOre: 0 }, { account: 2990, debitOre: 0, creditOre: x }];
    case 'accrued_income': return [{ account: 1790, debitOre: x, creditOre: 0 }, { account: a.account, debitOre: 0, creditOre: x }];
    case 'prepaid_income': return [{ account: a.account, debitOre: x, creditOre: 0 }, { account: 2990, debitOre: 0, creditOre: x }];
  }
}

export function yearEnd(i: YearEndInput) {
  const taxYear = Number(i.year.to.slice(0, 4));
  const date = i.year.to;
  const warnings: string[] = [];
  const needs: string[] = [];

  // Redan gjort? Bolagsskatt eller årets resultat bokförda betyder att bokslutet är gjort.
  const done = i.rows.some((r) => (r.account === 8910 || r.account === 8999) && (r.debitOre || r.creditOre));

  const vouchers: ProposedVoucher[] = [];
  const extra: LedgerEntry[] = [];
  const add = (v: ProposedVoucher) => {
    const lines = v.lines.filter((l) => l.debitOre || l.creditOre);
    if (!lines.length) return;
    vouchers.push({ ...v, lines });
    extra.push(...lines.map((l) => ({ voucher: v.key, date, ...l })));
  };

  // 1. Avskrivningar.
  const assets = i.depreciate ? depreciation(i) : [];
  add({ key: 'depreciation', date, description: `Avskrivningar enligt plan ${taxYear}`,
    lines: assets.flatMap((a) => [{ account: a.cost, debitOre: a.depreciationOre, creditOre: 0 }, { account: a.acc, debitOre: 0, creditOre: a.depreciationOre }]) });

  // 2. Periodiseringar.
  for (const a of i.accruals) if (!(a.amountOre > 0)) warnings.push(`Periodiseringen "${a.text}" saknar belopp.`);
  add({ key: 'accruals', date, description: `Periodiseringar ${taxYear}`, lines: i.accruals.filter((a) => a.amountOre > 0).flatMap(accrualLines) });

  const all = [...i.rows, ...extra];
  const resultBeforeDisp = -sumWhere(all, (a) => a >= 3000 && a <= 8799);
  const bookedDisp = -sumWhere(all, (a) => a >= 8800 && a <= 8899);
  const bookedTax = sumWhere(all, (a) => a >= 8900 && a <= 8989);

  // 3. Periodiseringsfonder: befintliga, tvingande återföring och schablonintäkt.
  const funds = i.accounts.map((a) => ({ account: a.number, name: a.name, year: fundYear(a.number), ore: -(a.ibOre ?? 0) - sumWhere(i.rows, (x) => x === a.number) }))
    .filter((f) => f.year !== null && f.ore > 0) as Array<{ account: number; name: string; year: number; ore: number }>;
  const fundsAtStart = i.accounts.filter((a) => fundYear(a.number) !== null).reduce((s, a) => s - (a.ibOre ?? 0), 0);
  const mustReverse = funds.filter((f) => f.year <= taxYear - FUND_YEARS);
  const reversal = mustReverse.reduce((s, f) => s + f.ore, 0);
  let schablon = 0;
  if (fundsAtStart > 0) {
    if (i.govRatePct == null) needs.push(`Ange statslåneräntan den 30 november ${taxYear - 1}. Den behövs för schablonintäkten på periodiseringsfonderna.`);
    else schablon = Math.round((fundsAtStart * Math.max(i.govRatePct, MIN_GOV_RATE)) / 100);
  }

  const nonDeductible = sumWhere(all, (a) => NON_DEDUCTIBLE.has(a));
  const taxFree = -sumWhere(all, (a) => TAX_FREE.has(a));
  const surplusBeforeFund = resultBeforeDisp + bookedDisp + reversal + nonDeductible - taxFree + schablon - i.lossCarryForwardOre;
  const maxFund = surplusBeforeFund > 0 ? floorKr(surplusBeforeFund * FUND_SHARE) : 0;
  const fund = i.fundAllocation === 'max' ? maxFund : Math.max(0, Math.min(maxFund, floorKr(i.fundAllocation)));
  if (i.fundAllocation !== 'max' && i.fundAllocation > maxFund) warnings.push(`Avsättningen till periodiseringsfond är sänkt till högsta tillåtna, 25 % av överskottet.`);
  const taxable = surplusBeforeFund - fund;
  const taxableRounded = taxable > 0 ? Math.floor(taxable / 10_000) * 10_000 : 0;
  const tax = floorKr(taxableRounded * CORPORATE_TAX);
  const newLoss = taxable < 0 ? -taxable : 0;

  add({ key: 'funds', date, description: `Periodiseringsfond ${taxYear}`, lines: [
    ...mustReverse.flatMap((f) => [{ account: f.account, debitOre: f.ore, creditOre: 0 }, { account: 8819, debitOre: 0, creditOre: f.ore }]),
    { account: 8811, debitOre: fund, creditOre: 0 }, { account: fundAccount(taxYear), debitOre: 0, creditOre: fund },
  ] });
  const taxToBook = tax - bookedTax;
  add({ key: 'tax', date, description: `Beräknad bolagsskatt ${taxYear}`,
    lines: [{ account: 8910, debitOre: Math.max(taxToBook, 0), creditOre: Math.max(-taxToBook, 0) }, { account: 2512, debitOre: Math.max(-taxToBook, 0), creditOre: Math.max(taxToBook, 0) }] });

  const resultAfterTax = resultBeforeDisp + bookedDisp + reversal - fund - tax;
  const bookedResult = sumWhere(all, (a) => a === 8999);
  const toResult = resultAfterTax - bookedResult;
  add({ key: 'result', date, description: `Årets resultat ${taxYear}`,
    lines: [{ account: 8999, debitOre: Math.max(toResult, 0), creditOre: Math.max(-toResult, 0) }, { account: 2099, debitOre: Math.max(-toResult, 0), creditOre: Math.max(toResult, 0) }] });

  // Varningar som en konsult skulle ta upp.
  if (mustReverse.length) warnings.push(`${mustReverse.map((f) => `Periodiseringsfonden från ${f.year}`).join(' och ')} måste återföras i år. Det är med i förslaget.`);
  const prevResult = i.accounts.find((a) => a.number === 2099)?.ibOre ?? 0;
  if (prevResult && !i.rows.some((r) => r.account === 2099)) warnings.push('Föregående års resultat står kvar på 2099. Flytta det till 2091 (balanserat resultat) efter årsstämman.');
  if (sumWhere(all, (a) => a >= 8200 && a <= 8299)) warnings.push('Det finns resultat från värdepapper (8200–8299). Utdelningar och vinster på näringsbetingade andelar kan vara skattefria. Kontrollera INK2 innan du bokför skatten.');
  if (sumWhere(all, (a) => a >= 8400 && a <= 8499 && a !== 8423) > 5_000_000) warnings.push('Räntekostnaderna är höga. Ränteavdragsbegränsningen kan påverka skatten.');
  const smallAccruals = i.accruals.filter((a) => a.amountOre > 0 && a.amountOre < 500_000);
  if (smallAccruals.length) warnings.push('Periodiseringar under 5 000 kr behöver inte göras i ett mindre företag enligt K2, om det görs likadant varje år.');
  if (newLoss) warnings.push(`Skattemässigt underskott ${Math.round(newLoss / 100)} kr. Det får dras av nästa år.`);

  const taxLines: TaxLine[] = [
    { label: 'Resultat före bokslutsdispositioner och skatt', ore: resultBeforeDisp, note: 'efter avskrivningar och periodiseringar ovan' },
    ...(bookedDisp ? [{ label: 'Bokslutsdispositioner som redan är bokförda', ore: bookedDisp }] : []),
    ...(reversal ? [{ label: 'Återföring av periodiseringsfond', ore: reversal }] : []),
    ...(nonDeductible ? [{ label: 'Ej avdragsgilla kostnader', ore: nonDeductible, note: [...NON_DEDUCTIBLE].filter(([a]) => sumWhere(all, (x) => x === a)).map(([a]) => a).join(', ') }] : []),
    ...(taxFree ? [{ label: 'Skattefria intäkter', ore: -taxFree }] : []),
    ...(schablon ? [{ label: 'Schablonintäkt på periodiseringsfonder', ore: schablon, note: `${Math.max(i.govRatePct ?? 0, MIN_GOV_RATE).toLocaleString('sv-SE')} % av ${Math.round(fundsAtStart / 100).toLocaleString('sv-SE')} kr` }] : []),
    ...(i.lossCarryForwardOre ? [{ label: 'Underskott från föregående år', ore: -i.lossCarryForwardOre }] : []),
    { label: 'Överskott före avsättning', ore: surplusBeforeFund, total: true },
    { label: 'Avsättning till periodiseringsfond', ore: -fund, note: `högst ${Math.round(maxFund / 100).toLocaleString('sv-SE')} kr` },
    { label: 'Skattepliktigt överskott', ore: taxableRounded, note: 'avrundat nedåt till hela hundratal kronor', total: true },
    { label: 'Bolagsskatt 20,6 %', ore: tax },
    { label: 'Årets resultat efter skatt', ore: resultAfterTax, total: true },
  ];

  return {
    taxYear, done, needs, warnings, assets, funds, vouchers,
    figures: { resultBeforeDispOre: resultBeforeDisp, surplusBeforeFundOre: surplusBeforeFund, maxFundOre: maxFund, fundOre: fund, taxableOre: taxableRounded, taxOre: tax, resultAfterTaxOre: resultAfterTax, newLossOre: newLoss, schablonOre: schablon },
    taxLines,
  };
}
