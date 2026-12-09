/**
 * Balansräkningen per ett bokslutsdatum som facit: läses från en SIE-fil, en PDF eller en textfil,
 * och jämförs med Fortnox utgående saldon för året och ingående balanser för nästa år. Rena funktioner.
 */
import { toOre } from './bank.js';

export interface FacitAccount { account: number; name: string; ore: number }
export interface ParsedFacit {
  source: 'sie' | 'text';
  /** Bokslutsdatumet om filen anger det (SIE #RAR 0). */
  date: string | null;
  accounts: FacitAccount[];
  /** Hur tecknen tolkades: debet positivt, eller skulder och eget kapital som positiva tal (vänds). */
  convention: 'signed' | 'flipped';
  /** Summan av alla konton efter tolkning. 0 när balansräkningen går jämnt ut. */
  sumOre: number;
  skipped: string[];
}

const isBalance = (a: number) => a >= 1000 && a <= 2999;
const iso = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;

/** SIE 4: #KONTO för namn, #UB 0 för utgående balans, #RAR 0 för året. Belopp med punkt, debet positivt. */
export function parseSie(text: string): ParsedFacit | null {
  if (!/^#(FLAGGA|SIETYP|KONTO|UB)\b/m.test(text)) return null;
  const names = new Map<number, string>();
  for (const m of text.matchAll(/^#KONTO\s+(\d{4})\s+"?([^"\r\n]*)"?/gm)) names.set(Number(m[1]), m[2]!.trim());
  const rar = /^#RAR\s+0\s+(\d{8})\s+(\d{8})/m.exec(text);
  const accounts: FacitAccount[] = [];
  for (const m of text.matchAll(/^#UB\s+0\s+(\d{4})\s+(-?[\d.]+)/gm)) {
    const account = Number(m[1]);
    const ore = Math.round(Number(m[2]) * 100);
    if (isBalance(account) && ore !== 0) accounts.push({ account, name: names.get(account) ?? '', ore });
  }
  const sumOre = accounts.reduce((s, a) => s + a.ore, 0);
  return { source: 'sie', date: rar ? iso(rar[2]!) : null, accounts, convention: 'signed', sumOre, skipped: [] };
}

/** Belopp i slutet av en rad: "52 100,00", "-1 234,56", "1 250" eller "(1 250)". */
const AMOUNT = /(?:\(\s*)?[-−]?\d{1,3}(?:[  ]\d{3})*(?:,\d{1,2})?(?:\s*\))?\s*$/;

/**
 * Rader som börjar med ett kontonummer, följt av namn och belopp, t.ex. Fortnox balansrapport
 * (sista beloppet är utgående balans) eller en enkel lista "1930 Företagskonto 52 100,00".
 */
export function parseBalanceText(lines: string[]): ParsedFacit {
  const found = new Map<number, FacitAccount>();
  const skipped: string[] = [];
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim();
    const m = /^(\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    const account = Number(m[1]);
    if (!isBalance(account)) continue;
    const am = AMOUNT.exec(m[2]!);
    const name = am ? m[2]!.slice(0, am.index).replace(/[\s\d,.-]+$/, '').trim() : '';
    let ore = am ? toOre(am[0].replace(/[()]/g, '').trim()) : null;
    if (ore == null || !name) { skipped.push(line); continue; }
    if (/^\(/.test(am![0].trim())) ore = -Math.abs(ore);
    found.set(account, { account, name, ore });
  }
  const accounts = [...found.values()].filter((a) => a.ore !== 0).sort((a, b) => a.account - b.account);
  // Debet positivt: allt summerar till 0 (eller till årets resultat om det inte ligger på ett konto).
  // En uppställd balansräkning visar i stället skulder och eget kapital som positiva tal.
  const signed = accounts.reduce((s, a) => s + a.ore, 0);
  const assets = accounts.filter((a) => a.account < 2000).reduce((s, a) => s + a.ore, 0);
  const claims = accounts.filter((a) => a.account >= 2000).reduce((s, a) => s + a.ore, 0);
  const flip = signed !== 0 && (assets === claims || Math.abs(assets - claims) < Math.abs(signed));
  const out = flip ? accounts.map((a) => (a.account >= 2000 ? { ...a, ore: -a.ore } : a)) : accounts;
  return { source: 'text', date: null, accounts: out, convention: flip ? 'flipped' : 'signed', sumOre: out.reduce((s, a) => s + a.ore, 0), skipped };
}

export type FacitStatus = 'ok' | 'opening' | 'books' | 'both';
export interface FacitRow { account: number; name: string; facitOre: number; closingOre: number; openingOre: number | null; status: FacitStatus }

/**
 * Jämför facit med Fortnox. ok: allt stämmer. opening: året stämmer men nästa års ingående balans gör det inte
 * (rättas genom att uppdatera ingående balanser i Fortnox). books: årets bokföring i Fortnox skiljer från facit
 * (bokslutet är inte helt bokfört); nästa års ingående balans följer då samma fel. both: dessutom skiljer
 * ingående balansen från årets utgående.
 */
export function compareFacit(facit: FacitAccount[], closing: Map<number, number>, opening: Map<number, number> | null, names: Map<number, string>) {
  const f = new Map(facit.map((a) => [a.account, a]));
  const all = new Set([...f.keys(), ...[...closing.keys()].filter(isBalance), ...(opening ? [...opening.keys()].filter(isBalance) : [])]);
  const rows: FacitRow[] = [];
  for (const account of [...all].sort((a, b) => a - b)) {
    const facitOre = f.get(account)?.ore ?? 0;
    const closingOre = closing.get(account) ?? 0;
    const openingOre = opening ? opening.get(account) ?? 0 : null;
    if (facitOre === 0 && closingOre === 0 && !openingOre) continue;
    const books = closingOre !== facitOre;
    // Ingående balans som bara följer ett fel i årets bokföring är inte ett eget fel: den rättas när året rättats.
    const ib = openingOre != null && openingOre !== facitOre && openingOre !== closingOre;
    rows.push({ account, name: f.get(account)?.name || names.get(account) || '', facitOre, closingOre, openingOre,
      status: books && ib ? 'both' : books ? 'books' : ib ? 'opening' : 'ok' });
  }
  const bad = rows.filter((r) => r.status !== 'ok');
  const sum = (k: (r: FacitRow) => number) => bad.reduce((s, r) => s + Math.abs(k(r)), 0);
  return {
    rows,
    booksDiff: bad.filter((r) => r.status === 'books' || r.status === 'both').length,
    /** Konton där nästa års ingående balans inte är lika med facit, oavsett orsak. */
    openingDiff: rows.filter((r) => r.openingOre != null && r.openingOre !== r.facitOre).length,
    booksDiffOre: sum((r) => (r.status === 'books' || r.status === 'both' ? r.closingOre - r.facitOre : 0)),
    openingDiffOre: rows.reduce((s, r) => s + (r.openingOre != null ? Math.abs(r.openingOre - r.facitOre) : 0), 0),
  };
}
