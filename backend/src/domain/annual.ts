/**
 * Årsredovisning för ett mindre aktiebolag enligt K2 (BFNAR 2016:10) och underlag till INK2,
 * ur Boks kopia av huvudboken. Resultaträkningen är kostnadsslagsindelad, och raderna följer
 * årsredovisningslagens uppställning med BAS-kontona. Rena funktioner.
 */
import type { AccountInfo, LedgerEntry } from './closing.js';

/** Andelen av obeskattade reserver som räknas som eget kapital i soliditeten (1 − 20,6 %). */
const EQUITY_SHARE = 1 - 0.206;

interface Line { label: string; from: number; to: number; except?: number[] }

/** Resultaträkningens rader. Belopp med tecken: intäkter positiva, kostnader negativa. */
const RR: Line[] = [
  { label: 'Nettoomsättning', from: 3000, to: 3799 },
  { label: 'Övriga rörelseintäkter', from: 3800, to: 3999 },
  { label: 'Råvaror och förnödenheter', from: 4000, to: 4999 },
  { label: 'Övriga externa kostnader', from: 5000, to: 6999 },
  { label: 'Personalkostnader', from: 7000, to: 7699 },
  { label: 'Av- och nedskrivningar av materiella och immateriella anläggningstillgångar', from: 7700, to: 7899 },
  { label: 'Övriga rörelsekostnader', from: 7900, to: 7999 },
];
const FIN: Line[] = [
  { label: 'Resultat från andelar och värdepapper', from: 8000, to: 8299 },
  { label: 'Övriga ränteintäkter och liknande resultatposter', from: 8300, to: 8399 },
  { label: 'Räntekostnader och liknande resultatposter', from: 8400, to: 8499 },
];

/** Balansräkningens rader, grupperade. Tillgångar debet positivt, eget kapital och skulder kredit positivt. */
const BR_ASSETS: Array<{ group: string; lines: Line[] }> = [
  { group: 'Immateriella anläggningstillgångar', lines: [{ label: 'Immateriella anläggningstillgångar', from: 1000, to: 1099 }] },
  { group: 'Materiella anläggningstillgångar', lines: [
    { label: 'Byggnader och mark', from: 1100, to: 1199 },
    { label: 'Maskiner och inventarier', from: 1200, to: 1299 },
  ] },
  { group: 'Finansiella anläggningstillgångar', lines: [{ label: 'Finansiella anläggningstillgångar', from: 1300, to: 1399 }] },
  { group: 'Varulager', lines: [{ label: 'Varulager', from: 1400, to: 1499 }] },
  { group: 'Kortfristiga fordringar', lines: [
    { label: 'Kundfordringar', from: 1500, to: 1599 },
    { label: 'Övriga fordringar', from: 1600, to: 1699 },
    { label: 'Förutbetalda kostnader och upplupna intäkter', from: 1700, to: 1799 },
  ] },
  { group: 'Kortfristiga placeringar', lines: [{ label: 'Kortfristiga placeringar', from: 1800, to: 1899 }] },
  { group: 'Kassa och bank', lines: [{ label: 'Kassa och bank', from: 1900, to: 1999 }] },
];
const BR_LIAB: Array<{ group: string; lines: Line[] }> = [
  { group: 'Obeskattade reserver', lines: [{ label: 'Periodiseringsfonder', from: 2110, to: 2149 }, { label: 'Övriga obeskattade reserver', from: 2100, to: 2199, except: range(2110, 2149) }] },
  { group: 'Avsättningar', lines: [{ label: 'Avsättningar', from: 2200, to: 2299 }] },
  { group: 'Långfristiga skulder', lines: [{ label: 'Långfristiga skulder', from: 2300, to: 2399 }] },
  { group: 'Kortfristiga skulder', lines: [
    { label: 'Leverantörsskulder', from: 2440, to: 2449 },
    { label: 'Skatteskulder', from: 2500, to: 2599 },
    { label: 'Övriga skulder', from: 2400, to: 2899, except: [...range(2440, 2449), ...range(2500, 2599)] },
    { label: 'Upplupna kostnader och förutbetalda intäkter', from: 2900, to: 2999 },
  ] },
];

function range(a: number, b: number) { return Array.from({ length: b - a + 1 }, (_, i) => a + i); }
const inLine = (l: Line) => (a: number) => a >= l.from && a <= l.to && !l.except?.includes(a);

/** Saldo per konto: utgående balans för balanskonton, årets rörelse för resultatkonton. Debet positivt. */
export function closingBalances(accounts: AccountInfo[], rows: LedgerEntry[]) {
  const m = new Map<number, number>();
  for (const a of accounts) if (a.number < 3000 && a.ibOre) m.set(a.number, a.ibOre);
  for (const r of rows) m.set(r.account, (m.get(r.account) ?? 0) + r.debitOre - r.creditOre);
  return m;
}
/** Ingående balans, dvs. föregående års utgående. */
export function openingBalances(accounts: AccountInfo[]) {
  return new Map(accounts.filter((a) => a.number < 3000 && a.ibOre).map((a) => [a.number, a.ibOre!] as [number, number]));
}

const sum = (m: Map<number, number>, f: (a: number) => boolean) => [...m].filter(([a]) => f(a)).reduce((s, [, v]) => s + v, 0);

export interface Period { cur: Map<number, number>; prev: Map<number, number> | null }
export interface StatementLine { label: string; cur: number; prev: number | null; total?: boolean; note?: number }

/** Resultaträkningen för året och, om föregående år finns i kopian, jämförelseåret. */
export function incomeStatement(cur: Map<number, number>, prev: Map<number, number> | null) {
  const v = (m: Map<number, number> | null, f: (a: number) => boolean) => (m ? -sum(m, f) : null);
  const line = (l: Line): StatementLine => ({ label: l.label, cur: v(cur, inLine(l))!, prev: v(prev, inLine(l)) });
  const tot = (label: string, f: (a: number) => boolean): StatementLine => ({ label, cur: v(cur, f)!, prev: v(prev, f), total: true });
  const nonzero = (x: StatementLine) => x.cur !== 0 || (x.prev ?? 0) !== 0;
  const lines: StatementLine[] = [
    ...RR.slice(0, 2).map(line).filter(nonzero),
    ...RR.slice(2).map(line).filter(nonzero),
    tot('Rörelseresultat', (a) => a >= 3000 && a <= 7999),
    ...FIN.map(line).filter(nonzero),
    tot('Resultat efter finansiella poster', (a) => a >= 3000 && a <= 8799),
    ...[{ label: 'Bokslutsdispositioner', from: 8800, to: 8899 }].map(line).filter(nonzero),
    tot('Resultat före skatt', (a) => a >= 3000 && a <= 8899),
    ...[{ label: 'Skatt på årets resultat', from: 8900, to: 8989 }].map(line).filter(nonzero),
    tot('Årets resultat', (a) => a >= 3000 && a <= 8989),
  ];
  return lines;
}

/**
 * Balansräkningen. Årets resultat räknas fram ur resultaträkningen. Det som står på 2099 utöver
 * det (t.ex. föregående års resultat som inte flyttats) visas som balanserat resultat.
 */
export function balanceSheet(cur: Map<number, number>, prev: Map<number, number> | null, result: { cur: number; prev: number | null }) {
  const v = (m: Map<number, number> | null, f: (a: number) => boolean, sign: number) => (m ? sign * sum(m, f) : null);
  const build = (groups: typeof BR_ASSETS, sign: number) => groups.map((g) => ({
    group: g.group,
    lines: g.lines.map((l) => ({ label: l.label, cur: v(cur, inLine(l), sign)!, prev: v(prev, inLine(l), sign) })).filter((x) => x.cur !== 0 || (x.prev ?? 0) !== 0),
  })).filter((g) => g.lines.length);
  const assets = build(BR_ASSETS, 1);
  // Ett års resultatkonton är inte stängda förrän 8999 bokförts: deras rörelse hör till eget kapital.
  const equity = (m: Map<number, number> | null, r: number | null) => {
    if (!m) return null;
    const bound = -sum(m, (a) => a >= 2080 && a <= 2089);
    const free = -sum(m, (a) => a >= 2090 && a <= 2099) - sum(m, (a) => a >= 3000 && a <= 8999);
    const res = r ?? 0;
    return { bound, retained: free - res, result: res };
  };
  const eqCur = equity(cur, result.cur)!;
  const eqPrev = equity(prev, result.prev);
  const equityGroup = {
    group: 'Eget kapital',
    lines: [
      { label: 'Aktiekapital och annat bundet eget kapital', cur: eqCur.bound, prev: eqPrev?.bound ?? null },
      { label: 'Balanserat resultat', cur: eqCur.retained, prev: eqPrev?.retained ?? null },
      { label: 'Årets resultat', cur: eqCur.result, prev: eqPrev?.result ?? null },
    ],
  };
  const liabilities = [equityGroup, ...build(BR_LIAB, -1)];
  const total = (gs: typeof assets) => ({
    cur: gs.flatMap((g) => g.lines).reduce((s, l) => s + l.cur, 0),
    prev: prev ? gs.flatMap((g) => g.lines).reduce((s, l) => s + (l.prev ?? 0), 0) : null,
  });
  return { assets, liabilities, totalAssets: total(assets), totalLiabilities: total(liabilities), equity: eqCur, equityPrev: eqPrev };
}

/** Soliditet: justerat eget kapital (eget kapital + 79,4 % av obeskattade reserver) genom totala tillgångar. */
export function solidity(m: Map<number, number>, equityOre: number) {
  const assets = sum(m, (a) => a >= 1000 && a <= 1999);
  const untaxed = -sum(m, (a) => a >= 2100 && a <= 2199);
  return assets > 0 ? Math.round(((equityOre + untaxed * EQUITY_SHARE) / assets) * 1000) / 10 : null;
}

/** Not om materiella anläggningstillgångar: anskaffningsvärden och avskrivningar under året. */
export function fixedAssetNote(accounts: AccountInfo[], rows: LedgerEntry[], from: number, to: number, acc: number) {
  const ib = (f: (a: number) => boolean) => accounts.filter((a) => f(a.number)).reduce((s, a) => s + (a.ibOre ?? 0), 0);
  const isCost = (a: number) => a >= from && a <= to && a !== acc && a % 10 !== 9;
  const isAcc = (a: number) => a >= from && a <= to && a % 10 === 9;
  const costIb = ib(isCost);
  const bought = rows.filter((r) => isCost(r.account)).reduce((s, r) => s + r.debitOre, 0);
  const sold = rows.filter((r) => isCost(r.account)).reduce((s, r) => s + r.creditOre, 0);
  const accIb = -ib(isAcc);
  const dep = rows.filter((r) => isAcc(r.account)).reduce((s, r) => s + r.creditOre - r.debitOre, 0);
  if (!costIb && !bought && !accIb) return null;
  return { costIb, bought, sold, costUb: costIb + bought - sold, accIb, depreciation: dep, accUb: accIb + dep, bookValue: costIb + bought - sold - accIb - dep };
}

/** INK2R: belopp per SRU-kod i Fortnox kontoplan. Beloppen anges utan tecken, som på blanketten. */
export function ink2r(accounts: Array<AccountInfo & { sru: string | null }>, m: Map<number, number>) {
  const out = new Map<string, { sru: string; ore: number; accounts: number[] }>();
  const missing: number[] = [];
  for (const [a, v] of m) {
    if (!v) continue;
    const sru = accounts.find((x) => x.number === a)?.sru;
    if (!sru) { missing.push(a); continue; }
    const e = out.get(sru) ?? { sru, ore: 0, accounts: [] };
    e.ore += v;
    e.accounts.push(a);
    out.set(sru, e);
  }
  return {
    fields: [...out.values()].map((e) => ({ ...e, ore: Math.abs(e.ore), accounts: e.accounts.sort((x, y) => x - y) })).filter((e) => e.ore).sort((x, y) => x.sru.localeCompare(y.sru)),
    missing: missing.sort((x, y) => x - y),
  };
}

export interface Disposition { availableOre: number; dividendOre: number; carriedOre: number; error: string | null }
/** Resultatdisposition: fritt eget kapital delas ut eller balanseras i ny räkning. */
export function disposition(freeEquityOre: number, dividendOre: number): Disposition {
  const error = dividendOre > freeEquityOre ? 'Utdelningen är större än det fria egna kapitalet.' : dividendOre < 0 ? 'Utdelningen kan inte vara negativ.' : null;
  return { availableOre: freeEquityOre, dividendOre, carriedOre: freeEquityOre - dividendOre, error };
}

/**
 * INK2S, skattemässiga justeringar, och INK2 sidan 1. Punkterna enligt blanketten.
 * VERIFIERA punktnumren mot årets blankett hos Skatteverket.
 */
export function ink2s(i: { resultOre: number; taxOre: number; nonDeductibleOre: number; taxFreeOre: number; schablonOre: number; lossOre: number }) {
  const surplus = i.resultOre + i.taxOre + i.nonDeductibleOre - i.taxFreeOre + i.schablonOre - i.lossOre;
  const f = [
    { point: '4.1', label: 'Årets resultat, vinst', ore: Math.max(i.resultOre, 0) },
    { point: '4.2', label: 'Årets resultat, förlust', ore: Math.max(-i.resultOre, 0) },
    { point: '4.3a', label: 'Bokförd skatt på årets resultat', ore: i.taxOre },
    { point: '4.3c', label: 'Andra bokförda kostnader som inte ska dras av', ore: i.nonDeductibleOre },
    { point: '4.5c', label: 'Andra bokförda intäkter som inte ska tas upp', ore: i.taxFreeOre },
    { point: '4.6a', label: 'Schablonintäkt på periodiseringsfonder vid årets ingång', ore: i.schablonOre },
    { point: '4.14a', label: 'Outnyttjat underskott från föregående år', ore: i.lossOre },
    { point: '4.15', label: 'Överskott', ore: Math.max(surplus, 0) },
    { point: '4.16', label: 'Underskott', ore: Math.max(-surplus, 0) },
  ].filter((x) => x.ore || x.point === '4.15' || x.point === '4.1');
  return {
    fields: f,
    page1: surplus >= 0 ? { point: '1.1', label: 'Överskott av näringsverksamhet', ore: surplus } : { point: '1.2', label: 'Underskott av näringsverksamhet', ore: -surplus },
  };
}
