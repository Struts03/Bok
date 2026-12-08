/**
 * Lärande ur huvudbokens historik: hur tidigare leverantörsfakturor bokfördes.
 *
 * För varje faktura tas kostnadskontot fram (debetraderna utom leverantörsskuld, moms
 * och öresavrundning) och momssatsen (moms delat med netto). En leverantör får ett
 * regelförslag när minst MIN_INVOICES fakturor finns, och nästan alla ligger på samma
 * konto med samma momssats. Annars lärs inget: hellre en fråga än en gissning.
 */

export interface HistoryRow { account: number; debitOre: number; creditOre: number }

export interface HistoryInvoice {
  /** Fakturans id i huvudboken (Fortnox GivenNumber). */
  externalId: string;
  supplierNo: string;
  supplierOrgnr: string | null;
  supplierName: string;
  date: string;
  currency: string;
  totalOre: number;
  vatOre: number;
  rows: HistoryRow[];
}

/** Konton som inte är kostnaden: leverantörsskuld, moms och öresavrundning. */
export const isCostAccount = (a: number) => !(a === 2440 || (a >= 2600 && a <= 2699) || a === 3740) && a >= 1000 && a <= 8999;

const RATES = [25, 12, 6, 0];
/** Toleransen när momssatsen räknas fram, i öre: avrundning per rad kan ge några kronor. */
const VAT_TOLERANCE_ORE = 200;

/** Kostnadskontot om hela kostnaden ligger på ett konto, annars null. */
export function costAccount(rows: HistoryRow[]): number | null {
  const sums = new Map<number, number>();
  for (const r of rows) {
    if (!isCostAccount(r.account)) continue;
    const net = r.debitOre - r.creditOre;
    if (net !== 0) sums.set(r.account, (sums.get(r.account) ?? 0) + net);
  }
  const nonzero = [...sums].filter(([, v]) => v !== 0);
  return nonzero.length === 1 ? nonzero[0]![0] : null;
}

/** Momssatsen ur moms och totalbelopp, om den stämmer med en svensk sats. */
export function vatRate(totalOre: number, vatOre: number): number | null {
  const net = totalOre - vatOre;
  if (net <= 0) return null;
  for (const r of RATES) if (Math.abs(Math.round((net * r) / 100) - vatOre) <= VAT_TOLERANCE_ORE) return r;
  return null;
}

export const MIN_INVOICES = 3;
/** Så stor andel av leverantörens fakturor som måste ligga på samma konto och sats. */
export const MIN_SHARE = 0.8;

export interface Learned {
  supplierNo: string;
  supplierOrgnr: string | null;
  supplierName: string;
  invoices: number;
  /** Förslaget, eller null med ett skäl. */
  account: number | null;
  vatRate: number | null;
  /** Fakturor på förslagets konto och sats. */
  matching: number;
  maxTotalOre: number;
  why: string;
}

export function learn(invoices: HistoryInvoice[]): Learned[] {
  const bySupplier = new Map<string, HistoryInvoice[]>();
  for (const i of invoices) bySupplier.set(i.supplierNo, [...(bySupplier.get(i.supplierNo) ?? []), i]);
  const out: Learned[] = [];
  for (const [supplierNo, list] of bySupplier) {
    const first = list[0]!;
    const base = { supplierNo, supplierOrgnr: first.supplierOrgnr, supplierName: first.supplierName, invoices: list.length, maxTotalOre: Math.max(...list.map((i) => Math.abs(i.totalOre))) };
    const none = (why: string): Learned => ({ ...base, account: null, vatRate: null, matching: 0, why });
    const sek = list.filter((i) => i.currency === 'SEK' && i.totalOre > 0);
    if (!sek.length) { out.push(none('Bara fakturor i utländsk valuta eller krediter')); continue; }
    const keys = new Map<string, number>();
    for (const i of sek) {
      const a = costAccount(i.rows);
      const r = vatRate(i.totalOre, i.vatOre);
      if (a == null || r == null) continue;
      keys.set(`${a}:${r}`, (keys.get(`${a}:${r}`) ?? 0) + 1);
    }
    const best = [...keys].sort((x, y) => y[1] - x[1])[0];
    if (!best) { out.push(none('Fakturorna är fördelade på flera konton eller momssatser')); continue; }
    const [a, r] = best[0].split(':').map(Number) as [number, number];
    const matching = best[1];
    const result = { ...base, account: a, vatRate: r, matching };
    if (matching < MIN_INVOICES) out.push({ ...result, account: null, vatRate: null, why: `${matching} av ${MIN_INVOICES} fakturor som behövs` });
    else if (matching / list.length < MIN_SHARE) out.push({ ...result, account: null, vatRate: null, why: `Bara ${matching} av ${list.length} fakturor på samma konto och moms` });
    else out.push({ ...result, why: `${matching} av ${list.length} fakturor på konto ${a}, moms ${r} %` });
  }
  return out.sort((x, y) => y.invoices - x.invoices);
}

/** Gränsen för automatik: största belopp hittills plus en fjärdedel, avrundat uppåt till hundratal kronor. */
export const limitFor = (maxTotalOre: number) => Math.ceil((maxTotalOre * 1.25) / 10_000) * 10_000;
