/**
 * Svenska format: belopp, datum, org.nr, bankgiro och kontrollsiffror.
 * Allt här är deterministiskt och testat utan LLM.
 */
import { parseSek } from '../domain/money.js';

/** Luhn (mod 10). Används för org.nr och bankgiro. */
export function luhnOk(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** "556677-8899", "5566778899" eller "SE556677889901" till "556677-8899". */
export function normOrgnr(s: string): string | null {
  const vat = /SE\s?(\d{10})\s?01/i.exec(s);
  const d = vat ? vat[1]! : s.replace(/\D/g, '');
  if (d.length === 12 && /^(16|19|20)/.test(d)) return normOrgnr(d.slice(2));
  if (d.length !== 10) return null;
  return `${d.slice(0, 6)}-${d.slice(6)}`;
}
export const orgnrValid = (o: string) => luhnOk(o.replace(/\D/g, ''));

/** Bankgiro skrivs NNN-NNNN eller NNNN-NNNN. */
export function normBankgiro(s: string): string | null {
  const d = s.replace(/\D/g, '');
  if (d.length < 7 || d.length > 8) return null;
  return `${d.slice(0, d.length - 4)}-${d.slice(-4)}`;
}
export const bankgiroValid = (b: string) => luhnOk(b.replace(/\D/g, ''));

const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];

function iso(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Datum i de former som syns på svenska fakturor. Tvetydiga former (3/11) godtas inte. */
export const DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b|\b(\d{4})(\d{2})(\d{2})\b|\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b|\b(\d{1,2})\s+(januari|februari|mars|april|maj|juni|juli|augusti|september|oktober|november|december)\s+(\d{4})\b/i;
export function parseDate(s: string): string | null {
  const m = DATE_RE.exec(s);
  if (!m) return null;
  if (m[1]) return iso(+m[1], +m[2]!, +m[3]!);
  if (m[4]) return iso(+m[4], +m[5]!, +m[6]!);
  if (m[7]) return iso(+m[9]!, +m[8]!, +m[7]);
  return iso(+m[12]!, MONTHS.indexOf(m[11]!.toLowerCase()) + 1, +m[10]!);
}

/**
 * Belopp: kräver två decimaler eller "kr"/"SEK" efter, så att t.ex. momssatsen 25 inte läses som ett belopp.
 * Tusentalsavgränsare får vara mellanslag, hårt mellanslag eller punkt.
 */
export const AMOUNT_RE = /[-−]?\s?\d{1,3}(?:[  .]\d{3})*,\d{2}(?!\d)|[-−]?\s?\d+[.,]\d{2}(?!\d)|[-−]?\s?\d{1,3}(?:[  ]\d{3})*(?=\s*(?:kr|sek)\b)/i;
export function parseAmount(s: string): number | null {
  const m = AMOUNT_RE.exec(s);
  if (!m) return null;
  let t = m[0].replace(/\s/g, '');
  // 1.234,56 → 1234,56
  if (/\.\d{3}/.test(t) && t.includes(',')) t = t.replace(/\./g, '');
  try {
    return parseSek(t);
  } catch {
    return null;
  }
}

export const norm = (s: string) => s.toLowerCase().replace(/[\s  ]+/g, ' ').trim();
