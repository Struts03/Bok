/**
 * Avstämning av bokföringen, som en redovisningskonsult gör varje månad: går verifikationerna
 * jämnt ut, är föregående år avslutat, är momsen redovisad, stämmer kundfordringarna och banken.
 * Allt här är rena funktioner över Boks kopia av huvudboken.
 */
import { periodContaining, type VatPeriod, type VatPeriodKind } from './vat.js';

export interface LedgerEntry { voucher: string; date: string; account: number; debitOre: number; creditOre: number }
export interface AccountInfo { number: number; name: string; ibOre: number | null }

export interface Check { level: 'ok' | 'info' | 'warn' | 'fail'; title: string; detail?: string }

const isBalance = (a: number) => a >= 1000 && a <= 2999;
const isVatAccount = (a: number) => a >= 2610 && a <= 2649;
/** Bolagsskatt från och med 2021. */
export const CORPORATE_TAX = 0.206;

/** Saldo per konto till och med datumet, debet positivt. Balanskonton börjar på ingående balans. */
export function balances(accounts: AccountInfo[], rows: LedgerEntry[], until: string): Map<number, number> {
  const m = new Map<number, number>();
  for (const a of accounts) if (isBalance(a.number) && a.ibOre) m.set(a.number, a.ibOre);
  for (const r of rows) {
    if (r.date > until) continue;
    m.set(r.account, (m.get(r.account) ?? 0) + r.debitOre - r.creditOre);
  }
  return m;
}

const sum = (m: Map<number, number>, from: number, to: number) => [...m].filter(([a]) => a >= from && a <= to).reduce((s, [, v]) => s + v, 0);

/** Resultat för rader i intervallet. Intäkter och resultat positiva. */
export function result(rows: LedgerEntry[], from: string, to: string) {
  const m = balances([], rows.filter((r) => r.date >= from), to);
  const revenue = -sum(m, 3000, 3999);
  const beforeTax = -sum(m, 3000, 8899);
  return { revenueOre: revenue, resultBeforeTaxOre: beforeTax, estimatedTaxOre: Math.max(0, Math.round(beforeTax * CORPORATE_TAX)) };
}

/** Momsperioder i räkenskapsåret som har tagit slut. */
export function closedVatPeriods(kind: VatPeriodKind, yearFrom: string, yearTo: string, today: string): VatPeriod[] {
  const out: VatPeriod[] = [];
  let p = periodContaining(kind, yearFrom);
  while (p.end <= yearTo && p.end < today) {
    out.push(p);
    const next = new Date(`${p.end}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    p = periodContaining(kind, next.toISOString().slice(0, 10));
  }
  return out;
}

export interface ClosingInput {
  year: { from: string; to: string };
  accounts: AccountInfo[];
  rows: LedgerEntry[];
  today: string;
  vatKind: VatPeriodKind;
  bankAccount: number;
  /** Obetalt enligt kundreskontran, om den gick att läsa. */
  receivablesOre?: number | null;
  /** Obetalt på bokförda leverantörsfakturor enligt leverantörsreskontran, eller null. */
  payablesOre?: number | null;
  /** Föregående räkenskapsår i kopian, för att förklara ingående balanser som inte stämmer. */
  prev?: { from: string; to: string; accounts: AccountInfo[]; rows: LedgerEntry[] } | null;
}

/**
 * Varför ingående balanser inte går jämnt ut: förra årets utgående saldon per konto mot årets ingående,
 * och förra årets resultat. Saldon debet positivt.
 */
export function openingDiagnosis(prev: NonNullable<ClosingInput['prev']>, accounts: AccountInfo[]) {
  const ub = balances(prev.accounts, prev.rows, prev.to);
  const ib = new Map(accounts.filter((a) => isBalance(a.number)).map((a) => [a.number, a.ibOre ?? 0]));
  const names = new Map([...prev.accounts, ...accounts].map((a) => [a.number, a.name]));
  const diffs: Array<{ account: number; name: string; closingOre: number; openingOre: number }> = [];
  for (const a of new Set([...ub.keys(), ...ib.keys()])) {
    if (!isBalance(a)) continue;
    const c = ub.get(a) ?? 0;
    const o = ib.get(a) ?? 0;
    if (c !== o) diffs.push({ account: a, name: names.get(a) ?? '', closingOre: c, openingOre: o });
  }
  // Resultatkontona förra året. Vinst blir ett överskott på balanskontona tills den bokförs på 2099.
  const profit = -prev.rows.filter((r) => r.account >= 3000 && r.account <= 8999).reduce((s, r) => s + r.debitOre - r.creditOre, 0);
  // Går förra årets utgående balanser jämnt ut? Annars är förra årets resultat inte bokfört på 2099.
  const ubSum = [...ub].filter(([a]) => isBalance(a)).reduce((s, [, v]) => s + v, 0);
  return { diffs: diffs.sort((x, y) => x.account - y.account), profitOre: profit, closingSumOre: ubSum };
}

const krFmt = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** Hela kronor, ören stryks som i resten av Bok. */
const kr = (ore: number) => `${krFmt.format(Math.trunc(ore / 100))} kr`;

export function closingReview(i: ClosingInput) {
  const checks: Check[] = [];
  const asOf = i.today < i.year.to ? i.today : i.year.to;
  const bal = balances(i.accounts, i.rows, asOf);

  // 1. Varje verifikation ska gå jämnt ut.
  const perVoucher = new Map<string, number>();
  for (const r of i.rows) perVoucher.set(r.voucher, (perVoucher.get(r.voucher) ?? 0) + r.debitOre - r.creditOre);
  const unbalanced = [...perVoucher].filter(([, d]) => d !== 0).map(([v]) => v);
  checks.push(unbalanced.length
    ? { level: 'fail', title: `${unbalanced.length} verifikationer går inte jämnt ut`, detail: unbalanced.slice(0, 5).join(', ') }
    : { level: 'ok', title: `Alla ${perVoucher.size} verifikationer går jämnt ut` });

  // 2. Ingående balanser: finns de, och går de jämnt ut (föregående år avslutat)?
  const balanceAccounts = i.accounts.filter((a) => isBalance(a.number));
  if (balanceAccounts.length && balanceAccounts.every((a) => a.ibOre == null)) {
    checks.push({ level: 'warn', title: 'Ingående balanser saknas', detail: 'Fortnox angav inga ingående balanser, så saldona på balanskontona börjar på noll.' });
  } else {
    const ib = balanceAccounts.reduce((s, a) => s + (a.ibOre ?? 0), 0);
    if (ib === 0) checks.push({ level: 'ok', title: 'Ingående balanser går jämnt ut' });
    else if (!i.prev) {
      checks.push({ level: 'fail', title: 'Föregående år ser inte avslutat ut', detail: `De ingående balanserna skiljer ${kr(ib)}. Föregående års resultat är troligen inte överfört till eget kapital (2099), eller så är bokslutet inte klart.` });
    } else {
      const d = openingDiagnosis(i.prev, i.accounts);
      const y = i.prev.to.slice(0, 4);
      const list = d.diffs.slice(0, 6).map((x) => `${x.account} ${x.name}: utgående ${y} ${kr(x.closingOre)}, ingående nu ${kr(x.openingOre)}`).join('. ');
      const onlyResult = Math.abs(ib - d.profitOre) <= 100 && d.diffs.every((x) => x.account === 2099 || x.account === 2098);
      checks.push(onlyResult
        ? { level: 'fail', title: `Resultatet för ${y} är inte överfört till eget kapital`, detail: `Skillnaden i de ingående balanserna, ${kr(ib)}, är precis resultatet för ${y}. Det ska stå på 2099 Årets resultat. Är bokslutet för ${y} klart: bokför årets resultat på 2099 i ${y} och uppdatera sedan de ingående balanserna i Fortnox.` }
        : d.diffs.length
          ? { level: 'fail', title: `De ingående balanserna stämmer inte med ${y}s utgående`, detail: `${plural(d.diffs.length, 'konto skiljer', 'konton skiljer')}. ${list}${d.diffs.length > 6 ? ' …' : ''}. Troligen har något bokförts i ${y} efter att de ingående balanserna skapades, till exempel bokslutet. ${Math.abs(d.closingSumOre) <= 100
            ? `${y}s utgående balanser går jämnt ut, så det räcker att uppdatera de ingående balanserna i Fortnox från föregående år.`
            : `Även ${y}s utgående balanser skiljer ${kr(d.closingSumOre)}, vilket betyder att resultatet för ${y} (${kr(d.profitOre)}) inte är bokfört på 2099. Bokför bokslutet för ${y} först och uppdatera sedan de ingående balanserna i Fortnox.`}` }
          : { level: 'fail', title: 'Föregående år ser inte avslutat ut', detail: `De ingående balanserna skiljer ${kr(ib)}, men varje konto stämmer med ${y}s utgående saldo. Resultatet för ${y} är ${kr(d.profitOre)}. Kontrollera att bokslutet för ${y} är bokfört.` });
    }
  }

  // 3. Banken får inte vara negativ.
  const bank = bal.get(i.bankAccount) ?? 0;
  if (bank < 0) checks.push({ level: 'fail', title: `Bankkontot ${i.bankAccount} är negativt i bokföringen`, detail: `Saldo ${kr(bank)}. Troligen saknas en insättning, eller så är något bokfört två gånger.` });

  // 4. Momsen: efter varje avslutad period ska momskontona vara omförda till 2650.
  let prevLeft = 0;
  const vatIb = i.accounts.filter((a) => isVatAccount(a.number)).reduce((s, a) => s + (a.ibOre ?? 0), 0);
  const any2650 = i.rows.some((r) => r.account === 2650);
  let hinted = false;
  for (const p of closedVatPeriods(i.vatKind, i.year.from, i.year.to, i.today)) {
    const left = sum(balances(i.accounts, i.rows, p.end), 2610, 2649);
    const same = left === prevLeft;
    prevLeft = left;
    if (left === 0) { checks.push({ level: 'ok', title: `Momsen för ${p.label} är redovisad` }); continue; }
    // Utan nya momsrader står samma belopp kvar: perioden före är redan flaggad.
    if (same) continue;
    const late = p.deadline < i.today;
    checks.push({
      level: late ? 'fail' : 'warn',
      title: late ? `Momsen för ${p.label} är inte redovisad i bokföringen` : `Momsen för ${p.label} ska redovisas senast ${p.deadline}`,
      detail: `${kr(Math.abs(left))} står kvar på momskontona 2610–2649. Gör momsredovisningen i Fortnox, så förs momsen över till 2650.`
        + (!hinted && vatIb !== 0 ? ` Av det är ${kr(Math.abs(vatIb))} ingående balans, alltså moms från förra året som aldrig förts till 2650.` : '')
        + (!hinted && !any2650 && i.vatKind !== 'year' ? ` Ingen moms har förts till 2650 i år. Redovisar bolaget momsen en gång per år, ändra det under Inställningar.` : ''),
    });
    hinted = true;
  }
  const vat2650 = bal.get(2650) ?? 0;
  if (vat2650 < 0) checks.push({ level: 'info', title: `Moms att betala: ${kr(-vat2650)} (2650)`, detail: 'Den försvinner från 2650 när Skatteverket drar den från skattekontot och det bokförs.' });
  if (vat2650 > 0) checks.push({ level: 'info', title: `Moms att få tillbaka: ${kr(vat2650)} (2650)` });

  // 5. Kundfordringar mot kundreskontran.
  const ar = bal.get(1510) ?? 0;
  if (i.receivablesOre != null) {
    const diff = ar - i.receivablesOre;
    checks.push(Math.abs(diff) <= 100
      ? { level: 'ok', title: 'Kundfordringarna stämmer med obetalda kundfakturor' }
      : { level: 'warn', title: 'Kundfordringarna stämmer inte med kundreskontran', detail: `1510 visar ${kr(ar)}, obetalda kundfakturor ${kr(i.receivablesOre)}. Skillnad ${kr(diff)}. Troligen en inbetalning som bokförts utan att fakturan prickats av.` });
  }

  // 5b. Leverantörsskulder mot leverantörsreskontran.
  if (i.payablesOre != null) {
    const ap = -(bal.get(2440) ?? 0);
    const diff = ap - i.payablesOre;
    checks.push(Math.abs(diff) <= 100
      ? { level: 'ok', title: 'Leverantörsskulderna stämmer med obetalda leverantörsfakturor' }
      : { level: 'warn', title: 'Leverantörsskulderna stämmer inte med leverantörsreskontran', detail: `2440 visar ${kr(ap)}, obetalda leverantörsfakturor ${kr(i.payablesOre)}. Skillnad ${kr(diff)}. Troligen en betalning som bokförts som verifikation utan att fakturan prickats av, eller en faktura som bokförts utan leverantörsreskontran.` });
  }

  // 6. Skattekontot kan bara stämmas av mot Skatteverket.
  const tax = bal.get(1630);
  if (tax) checks.push({ level: 'info', title: `Skattekontot 1630: ${kr(tax)}`, detail: 'Jämför med saldot på skattekontot hos Skatteverket.' });

  const res = result(i.rows, i.year.from, asOf);
  const balanceSheet = [...bal].filter(([a, v]) => isBalance(a) && v !== 0).sort(([a], [b]) => a - b)
    .map(([number, ore]) => ({ number, name: i.accounts.find((a) => a.number === number)?.name ?? '', ore }));
  const order = { fail: 0, warn: 1, info: 2, ok: 3 };
  return {
    asOf,
    checks: checks.sort((a, b) => order[a.level] - order[b.level]),
    kpis: {
      ...res, bankOre: bank, vatOre: sum(bal, 2610, 2650), receivablesOre: ar,
      // Moms som fanns redan vid årets början, så att den inte tas för årets moms.
      vatOpeningOre: i.accounts.filter((a) => a.number >= 2610 && a.number <= 2650).reduce((s, a) => s + (a.ibOre ?? 0), 0),
      // Skillnaden i de ingående balanserna, som annars syns som en del av årets resultat på balansräkningen.
      openingGapOre: balanceAccounts.reduce((s, a) => s + (a.ibOre ?? 0), 0),
    },
    balanceSheet,
  };
}

export { isVatAccount };
