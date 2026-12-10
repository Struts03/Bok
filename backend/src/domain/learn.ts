/**
 * Förslag ur bolagets egen historik: hur har samma motpart bokförts på bankkontot tidigare?
 * Rena funktioner över Boks kopia av bokföringen. Inget AI, bara räkning.
 */
import { nameTokens } from './bank.js';

export interface HistoryVoucher { voucher: string; date: string; text: string; lines: Array<{ account: number; debitOre: number; creditOre: number }> }
export interface Learned { account: number; vatRate: number; count: number; total: number; examples: Array<{ voucher: string; date: string; text: string }>; sure: boolean }

/** Ord som säger hur pengarna gick, inte till vem. */
const NOISE = new Set(['AUTOGIRO', 'INBETALNING', 'TRANSAKTION', 'REF', 'SEK', 'KORTKOP', 'SWISH', 'BETALD', 'FAKTURA', 'LEVERANTORSFAKTURA', 'KUNDFAKTURA', 'UTBETALNING', 'PRIS', 'ENL', 'SPEC', 'VERIFIKATION']);
const words = (s: string) => new Set(nameTokens(s).filter((t) => t.length >= 4 && !NOISE.has(t)));
const isVat = (a: number) => a >= 2610 && a <= 2649;
const RATES = [25, 12, 6];

/** Motkontot och momssatsen i en verifikation på bankkontot, eller null om den inte går att använda som förslag. */
export function counterOf(v: HistoryVoucher, bankAccount: number): { account: number; vatRate: number; sign: number } | null {
  const bank = v.lines.filter((l) => l.account === bankAccount).reduce((s, l) => s + l.debitOre - l.creditOre, 0);
  if (!bank) return null;
  const others = v.lines.filter((l) => l.account !== bankAccount && !isVat(l.account));
  if (!others.length) return null;
  const main = others.reduce((a, b) => (Math.abs(b.debitOre - b.creditOre) > Math.abs(a.debitOre - a.creditOre) ? b : a));
  // Betalningar av fakturor (2440, 1510) går via reskontran, inte som en vanlig bokning.
  if (main.account === 2440 || main.account === 1510) return null;
  const vat = Math.abs(v.lines.filter((l) => isVat(l.account)).reduce((s, l) => s + l.debitOre - l.creditOre, 0));
  const net = Math.abs(bank) - vat;
  let vatRate = 0;
  if (vat && net > 0) {
    const r = (vat / net) * 100;
    const near = RATES.find((x) => Math.abs(x - r) < 0.6);
    if (near == null) return null; // blandad moms: inget enkelt förslag
    vatRate = near;
  }
  // Inbetalningar med moms är försäljning, som bokförs via kundfakturor.
  if (bank > 0 && vatRate) return null;
  return { account: main.account, vatRate, sign: Math.sign(bank) };
}

/** Förslag för en bankrad ur historiken. sure: minst två gånger och minst två tredjedelar på samma konto. */
export function suggestFromHistory(text: string, amountOre: number, history: HistoryVoucher[], bankAccount: number): Learned | null {
  const w = words(text);
  if (!w.size) return null;
  const hits: Array<{ v: HistoryVoucher; c: NonNullable<ReturnType<typeof counterOf>> }> = [];
  for (const v of history) {
    const vw = words(v.text);
    if (![...w].some((t) => vw.has(t))) continue;
    const c = counterOf(v, bankAccount);
    if (c && c.sign === Math.sign(amountOre)) hits.push({ v, c });
  }
  if (!hits.length) return null;
  const by = new Map<string, typeof hits>();
  for (const x of hits) {
    const k = `${x.c.account}:${x.c.vatRate}`;
    by.set(k, [...(by.get(k) ?? []), x]);
  }
  const [, best] = [...by.entries()].sort((a, b) => b[1].length - a[1].length || b[1].at(-1)!.v.date.localeCompare(a[1].at(-1)!.v.date))[0]!;
  const latest = [...best].sort((a, b) => b.v.date.localeCompare(a.v.date));
  return {
    account: best[0]!.c.account, vatRate: best[0]!.c.vatRate, count: best.length, total: hits.length,
    examples: latest.slice(0, 3).map((x) => ({ voucher: x.v.voucher, date: x.v.date, text: x.v.text })),
    sure: best.length >= 2 && best.length / hits.length >= 2 / 3,
  };
}
