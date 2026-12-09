/**
 * Lön eller utdelning för delägaren i ett fåmansaktiebolag, enligt 3:12-reglerna från 2026.
 *
 * Reglerna (VERIFIERA mot Skatteverket, källorna här är sekundära):
 * - Gränsbelopp = grundbelopp + lönebaserat utrymme + sparat utdelningsutrymme (+ räntebaserat
 *   utrymme, som anges för hand eftersom det bara gäller omkostnadsbelopp över 100 000 kr).
 * - Grundbelopp: 4 inkomstbasbelopp för året före utdelningsåret, fördelat efter ägarandel.
 * - Lönebaserat utrymme: 50 % av ägarens andel av löneunderlaget (kontanta löner i bolaget året
 *   före) minus 8 inkomstbasbelopp, högst 50 gånger ägarens egen lön. Inget krav på eget löneuttag.
 * - Sparat utdelningsutrymme räknas inte längre upp med ränta.
 * - Utdelning inom gränsbeloppet beskattas med 20 %. Över det som tjänst, upp till 90
 *   inkomstbasbelopp, och därutöver med 30 % i inkomst av kapital.
 *
 * Personlig skatt på lön räknas förenklat: kommunalskatt på hela lönen och statlig skatt 20 % över
 * brytpunkten. Grundavdrag och jobbskatteavdrag räknas inte, vilket gör lön något dyrare än den är.
 */

/** Inkomstbasbelopp per år, i öre. VERIFIERA. */
export const IBB: Record<number, number> = { 2024: 7_420_000, 2025: 8_060_000, 2026: 8_340_000 };
export const EMPLOYER_FEE = 0.3142;
export const CORPORATE_TAX = 0.206;
export const DIVIDEND_TAX = 0.2;
export const CAPITAL_TAX = 0.3;
export const STATE_TAX = 0.2;

export interface OwnerInputs {
  /** Ägarandel i procent. */
  ownershipPct: number;
  /** Sparat utdelningsutrymme från senaste K10, i öre. */
  savedOre: number;
  /** Räntebaserat utrymme, om omkostnadsbeloppet är över 100 000 kr. I öre. */
  interestSpaceOre: number;
  /** Kommunalskatt i procent. */
  municipalPct: number;
  /** Brytpunkt för statlig inkomstskatt (årslön), i öre. */
  breakpointOre: number;
  /** Förväntat resultat i år före ägarens lön och arbetsgivaravgifter, i öre. null: från bokföringen. */
  profitOre: number | null;
  /** Vad ägaren behöver ut efter skatt under ett år, i öre. null: inte angivet. */
  needNetOre: number | null;
}

const ibbFor = (year: number) => {
  const v = IBB[year];
  if (!v) throw new Error(`Inkomstbasbeloppet för ${year} saknas i regeltabellen`);
  return v;
};

/** Gränsbeloppet för utdelning under året `year`, med lönerna från året före. */
export function limit(year: number, i: { ownershipPct: number; salariesPrevOre: number; ownSalaryPrevOre: number; savedOre: number; interestSpaceOre: number }) {
  const ibb = ibbFor(year - 1);
  const share = i.ownershipPct / 100;
  const base = Math.round(4 * ibb * share);
  const wage = Math.max(0, Math.min(Math.round(0.5 * (share * i.salariesPrevOre - 8 * ibb)), 50 * i.ownSalaryPrevOre));
  return { year, ibbOre: ibb, baseOre: base, wageOre: wage, wageThresholdOre: 8 * ibb, savedOre: i.savedOre, interestOre: i.interestSpaceOre, totalOre: base + wage + i.savedOre + i.interestSpaceOre };
}

/** Förenklad skatt på lön: kommunalskatt på allt, statlig skatt över brytpunkten. */
export function salaryTax(salaryOre: number, municipalPct: number, breakpointOre: number) {
  return Math.round(salaryOre * (municipalPct / 100) + Math.max(0, salaryOre - breakpointOre) * STATE_TAX);
}

/** Skatt på utdelning: 20 % inom gränsbeloppet, därefter som tjänst upp till 90 IBB, sedan 30 %. */
export function dividendTax(dividendOre: number, limitOre: number, salaryOre: number, municipalPct: number, breakpointOre: number, ibbOre: number) {
  const low = Math.min(dividendOre, limitOre);
  const asWork = Math.min(Math.max(0, dividendOre - limitOre), 90 * ibbOre);
  const rest = Math.max(0, dividendOre - limitOre - asWork);
  const workTax = salaryTax(salaryOre + asWork, municipalPct, breakpointOre) - salaryTax(salaryOre, municipalPct, breakpointOre);
  return Math.round(low * DIVIDEND_TAX + workTax + rest * CAPITAL_TAX);
}

/**
 * Ett år: lön i år och utdelning av årets vinst nästa år. Allt bolaget tjänar efter lön och
 * bolagsskatt delas ut, men aldrig mer än vad som beskattas lågt om `onlyLow`.
 */
export function scenario(year: number, salaryOre: number, profitOre: number, i: OwnerInputs, opts: { onlyLow?: boolean } = {}) {
  const fee = Math.round(salaryOre * EMPLOYER_FEE);
  const before = profitOre - salaryOre - fee;
  const corpTax = Math.max(0, Math.round(before * CORPORATE_TAX));
  const after = before - corpTax;
  const lim = limit(year + 1, { ownershipPct: i.ownershipPct, salariesPrevOre: salaryOre, ownSalaryPrevOre: salaryOre, savedOre: i.savedOre, interestSpaceOre: i.interestSpaceOre });
  const available = Math.max(0, Math.round(after * (i.ownershipPct / 100)));
  const dividend = opts.onlyLow ? Math.min(available, lim.totalOre) : available;
  const sTax = salaryTax(salaryOre, i.municipalPct, i.breakpointOre);
  const dTax = dividendTax(dividend, lim.totalOre, salaryOre, i.municipalPct, i.breakpointOre, lim.ibbOre);
  const net = salaryOre - sTax + dividend - dTax;
  // Bolagets pengar som går åt för det ägaren får: lön, avgift och den vinst före skatt som utdelningen kräver.
  const used = salaryOre + fee + dividend / (1 - CORPORATE_TAX);
  return {
    perKrona: used > 0 ? Math.round((net / used) * 100) / 100 : null,
    salaryOre, employerFeeOre: fee, corporateTaxOre: corpTax, dividendOre: dividend, limitOre: lim.totalOre, wageSpaceOre: lim.wageOre,
    salaryTaxOre: sTax, dividendTaxOre: dTax, netOre: net, leftInCompanyOre: available - dividend,
    totalTaxOre: fee + corpTax + sTax + dTax,
  };
}

/**
 * Lönen att ta ut. Utdelning inom gränsbeloppet är billigast, sedan lön upp till brytpunkten.
 * Med ett behov: den lägsta lönen (i steg om 10 000 kr) som tillsammans med utdelningen nästa år
 * räcker. Utan behov visas bara jämförelsen.
 */
export function salaryPlan(year: number, profitOre: number, i: OwnerInputs) {
  const affordable = Math.max(0, Math.floor(profitOre / (1 + EMPLOYER_FEE)));
  const at = (s: number) => scenario(year, s, profitOre, i, { onlyLow: true });
  let recommended: ReturnType<typeof scenario> | null = null;
  let reachable = true;
  if (i.needNetOre != null) {
    for (let s = 0; s <= affordable + 1_000_000; s += 1_000_000) {
      const x = at(Math.min(s, affordable));
      if (x.netOre >= i.needNetOre) { recommended = x; break; }
      if (s >= affordable) break;
    }
    if (!recommended) { reachable = false; recommended = at(Math.min(i.breakpointOre, affordable)); }
  }
  const ibb = ibbFor(year);
  const points = [...new Set([0, Math.min(i.breakpointOre, affordable), Math.min(8 * ibb, affordable), recommended?.salaryOre ?? 0, affordable])]
    .sort((a, b) => a - b).map(at);
  return { recommended, reachable, points, affordableOre: affordable, breakpointOre: i.breakpointOre, wageThresholdOre: 8 * ibb };
}

/** Första inkomståret Boks K10 räknar för. Tidigare år gäller de gamla 3:12-reglerna (förenklingsregel, huvudregel och uppräkning). */
export const K10_FIRST_YEAR = 2026;

/**
 * K10 för inkomståret `year`: gränsbeloppet, ägarens utdelning under året och hur den beskattas,
 * och det sparade utdelningsutrymme som förs till nästa år.
 * VERIFIERA rutnumren och uppställningen mot Skatteverkets blankett för året; här används beskrivningar.
 */
export function k10(year: number, i: { ownershipPct: number; salariesPrevOre: number; ownSalaryPrevOre: number; savedOre: number; interestSpaceOre: number; dividendOre: number; municipalPct: number }) {
  if (year < K10_FIRST_YEAR) throw new Error(`Boks K10 gäller från inkomståret ${K10_FIRST_YEAR}. För ${year} gäller de tidigare 3:12-reglerna.`);
  const lim = limit(year, i);
  const ibb = ibbFor(year - 1);
  const low = Math.min(i.dividendOre, lim.totalOre);
  // Över gränsbeloppet: som inkomst av tjänst upp till 90 inkomstbasbelopp för året, resten som kapital.
  const ibbYear = IBB[year] ?? ibb;
  const asWork = Math.min(Math.max(0, i.dividendOre - lim.totalOre), 90 * ibbYear);
  const asCapitalHigh = Math.max(0, i.dividendOre - lim.totalOre - asWork);
  return {
    year, limit: lim,
    dividendOre: i.dividendOre,
    withinLimitOre: low,
    taxWithinLimitOre: Math.round(low * DIVIDEND_TAX),
    asWorkOre: asWork,
    asCapitalHighOre: asCapitalHigh,
    /** Ungefärlig skatt på delen som tjänst, med kommunalskatten och utan statlig skatt. */
    taxAsWorkApproxOre: Math.round(asWork * (i.municipalPct / 100)),
    savedNextOre: Math.max(0, lim.totalOre - i.dividendOre),
  };
}
