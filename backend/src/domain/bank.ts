import { createHash } from 'node:crypto';
import type { VoucherLine } from './types.js';
import { ACCOUNTS } from './voucher.js';

/**
 * Banken: inläsning av kontoutdrag och matchning mot det som redan finns.
 * Allt här är rena funktioner. Databas och huvudbok ligger i services/bank.ts.
 */

export interface BankLine {
  /** Bokföringsdag, YYYY-MM-DD. */
  date: string;
  /** Öre. Negativt = pengar ut. */
  amountOre: number;
  text: string;
  /** OCR, meddelande eller referens från banken. */
  reference?: string;
  /** Bankens eget id för raden (camt AcctSvcrRef), om det finns. */
  bankRef?: string;
  /** Saldo efter raden, om utdraget har det. */
  balanceOre?: number;
}

export interface ParsedStatement {
  format: 'camt053' | 'csv';
  lines: BankLine[];
  /** Rader som inte gick att läsa, med radnummer och orsak. */
  skipped: Array<{ row: number; reason: string }>;
  /** Saldo vid dagens slut enligt banken, för de dagar utdraget visar det. */
  balances: DayBalance[];
  /** Perioden utdraget gäller, om banken anger den (camt FrToDt, eller "Period …" över rubrikraden i CSV). */
  period?: { from: string; to: string };
  /** Saldot vid slutet av dagen före utdragets första dag, om det går att räkna fram. */
  opening?: DayBalance;
}

export interface DayBalance { date: string; balanceOre: number }

/**
 * Saldo vid dagens slut ur saldokolumnen. Bankerna listar raderna antingen äldst först eller
 * nyast först; ordningen avgörs av att saldot efter en rad är saldot före plus beloppet.
 * Går ordningen inte att avgöra, eller går saldona inte ihop, används inga saldon.
 */
const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** Raderna i datumordning, äldst först, enligt saldokolumnen. null om ordningen inte går att avgöra. */
function orderedByBalance(lines: BankLine[]): BankLine[] | null {
  if (!lines.length || lines.some((l) => l.balanceOre == null)) return null;
  let asc = 0, desc = 0;
  for (let k = 1; k < lines.length; k++) {
    const a = lines[k - 1]!, b = lines[k]!;
    if (a.balanceOre! + b.amountOre === b.balanceOre) asc++;
    if (b.balanceOre! + a.amountOre === a.balanceOre) desc++;
  }
  const n = lines.length - 1;
  let ordered: BankLine[];
  if (n === 0) ordered = lines;
  else if (asc === n && desc < n) ordered = lines;
  else if (desc === n && asc < n) ordered = [...lines].reverse();
  else return null;
  for (let k = 1; k < ordered.length; k++) if (ordered[k]!.date < ordered[k - 1]!.date) return null;
  return ordered;
}

/** Saldot före utdragets första rad: första radens saldo minus dess belopp, vid slutet av dagen före. */
export function openingFromLines(lines: BankLine[], period?: { from: string }): DayBalance | undefined {
  const o = orderedByBalance(lines);
  if (!o) return undefined;
  const first = o[0]!;
  const date = dayBefore(period && period.from <= first.date ? period.from : first.date);
  return { date, balanceOre: first.balanceOre! - first.amountOre };
}

export function dayEndBalances(lines: BankLine[]): DayBalance[] {
  const withBal = lines.filter((l) => l.balanceOre != null);
  if (withBal.length !== lines.length || !lines.length) return [];
  let asc = 0, desc = 0;
  for (let k = 1; k < lines.length; k++) {
    const a = lines[k - 1]!, b = lines[k]!;
    if (a.balanceOre! + b.amountOre === b.balanceOre) asc++;
    if (b.balanceOre! + a.amountOre === a.balanceOre) desc++;
  }
  const n = lines.length - 1;
  let ordered: BankLine[];
  if (n === 0) ordered = lines;
  else if (asc === n && desc < n) ordered = lines;
  else if (desc === n && asc < n) ordered = [...lines].reverse();
  else return [];
  for (let k = 1; k < ordered.length; k++) if (ordered[k]!.date < ordered[k - 1]!.date) return [];
  const out = new Map<string, number>();
  for (const l of ordered) out.set(l.date, l.balanceOre!);
  return [...out].map(([date, balanceOre]) => ({ date, balanceOre }));
}

/* ---------- Bankrader mot huvudboken ---------- */

/** En verifikations belopp på bankkontot (debet positivt), ur Boks kopia av bokföringen. */
export interface LedgerBankEntry { voucher: string; date: string; amountOre: number }
export interface LineToPair { id: string; date: string; amountOre: number; /** Rader som redan är avgjorda paras först. */ resolved: boolean; voucher?: string | null }

/** Så många dagar kan bokföringsdatum skilja från bankens bokföringsdag. */
export const LEDGER_MATCH_DAYS = 3;

/**
 * Parar bankrader med verifikationer på bankkontot: samma belopp, högst tre dagars skillnad, en till en.
 * Rader som redan är avgjorda (bokförda av Bok, kopplade eller redan parade) tar sina verifikationer
 * först, så att en öppen rad hellre förblir öppen än tar någon annans verifikation.
 */
export function matchLedgerRows(lines: LineToPair[], entries: LedgerBankEntry[]): Map<string, LedgerBankEntry> {
  const out = new Map<string, LedgerBankEntry>();
  const used = new Set<string>();
  for (const l of lines) {
    if (!l.voucher) continue;
    const e = entries.find((x) => x.voucher === l.voucher);
    if (e) { used.add(e.voucher); out.set(l.id, e); }
  }
  const order = [...lines].filter((l) => !l.voucher).sort((a, b) => Number(b.resolved) - Number(a.resolved) || a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  for (const l of order) {
    const best = entries
      .filter((e) => !used.has(e.voucher) && e.amountOre === l.amountOre && Math.abs(daysBetween(l.date, e.date)) <= LEDGER_MATCH_DAYS)
      .sort((a, b) => Math.abs(daysBetween(l.date, a.date)) - Math.abs(daysBetween(l.date, b.date)) || a.voucher.localeCompare(b.voucher))[0];
    if (!best) continue;
    used.add(best.voucher);
    out.set(l.id, best);
  }
  return out;
}

/** Verifikationernas nettobelopp på ett konto. En verifikation med flera rader på kontot blir ett belopp. */
export function ledgerBankEntries(rows: Array<{ voucher: string; date: string; account: number; debitOre: number; creditOre: number }>, account: number): LedgerBankEntry[] {
  const m = new Map<string, LedgerBankEntry>();
  for (const r of rows) {
    if (r.account !== account) continue;
    const e = m.get(r.voucher) ?? { voucher: r.voucher, date: r.date, amountOre: 0 };
    e.amountOre += r.debitOre - r.creditOre;
    m.set(r.voucher, e);
  }
  return [...m.values()].filter((e) => e.amountOre !== 0);
}

/* ---------- Inläsning ---------- */

export function parseStatement(bytes: Buffer): ParsedStatement {
  const text = decode(bytes);
  if (/<BkToCstmrStmt[\s>]/.test(text)) return parseCamt053(text);
  return parseCsv(text);
}

/** UTF-8, annars Windows-1252 (vanligt i svenska bankers CSV). */
function decode(bytes: Buffer): string {
  let s = bytes.toString('utf8');
  if (s.includes('�')) s = new TextDecoder('windows-1252').decode(bytes);
  return s.replace(/^﻿/, '');
}

const xmlText = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
function tag(xml: string, name: string): string | undefined {
  const m = xml.match(new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`));
  return m ? xmlText(m[1] ?? '') : undefined;
}
function tags(xml: string, name: string): string[] {
  return [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'g'))].map((m) => m[1] ?? '');
}

/** ISO 20022 camt.053, som alla stora svenska banker kan exportera. Bara bokförda poster. */
export function parseCamt053(xml: string): ParsedStatement {
  const lines: BankLine[] = [];
  const skipped: ParsedStatement['skipped'] = [];
  tags(xml, 'Ntry').forEach((e, i) => {
    const status = tag(tag(e, 'Sts') ?? '', 'Cd') ?? tag(e, 'Sts');
    if (status && status !== 'BOOK') return skipped.push({ row: i + 1, reason: `Inte bokförd (${status})` });
    const amt = e.match(/<(?:\w+:)?Amt[^>]*Ccy="([A-Z]{3})"[^>]*>([^<]+)</);
    if (!amt || !amt[1] || !amt[2]) return skipped.push({ row: i + 1, reason: 'Belopp saknas' });
    if (amt[1] !== 'SEK') return skipped.push({ row: i + 1, reason: `Valuta ${amt[1]} stöds inte` });
    const ore = toOre(amt[2]);
    if (ore === null || ore === 0) return skipped.push({ row: i + 1, reason: 'Ogiltigt belopp' });
    const sign = tag(e, 'CdtDbtInd') === 'DBIT' ? -1 : 1;
    const date = tag(tag(e, 'BookgDt') ?? '', 'Dt') ?? tag(tag(e, 'BookgDt') ?? '', 'DtTm')?.slice(0, 10);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return skipped.push({ row: i + 1, reason: 'Datum saknas' });
    const party = sign < 0 ? tag(tag(e, 'Cdtr') ?? '', 'Nm') : tag(tag(e, 'Dbtr') ?? '', 'Nm');
    const info = tag(e, 'AddtlNtryInf') ?? tags(e, 'Ustrd').map(xmlText).join(' ');
    const ref = tag(tag(e, 'CdtrRefInf') ?? '', 'Ref') ?? tag(e, 'EndToEndId');
    lines.push({
      date, amountOre: sign * ore,
      text: [party, info].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() || '(ingen text)',
      reference: ref && ref !== 'NOTPROVIDED' ? ref : undefined,
      bankRef: tag(e, 'AcctSvcrRef'),
    });
  });
  // Utgående bokfört saldo (CLBD) per utdrag.
  const balances: DayBalance[] = [];
  for (const b of tags(xml, 'Bal')) {
    const code = tag(tag(b, 'Tp') ?? '', 'Cd');
    if (code !== 'CLBD') continue;
    const amt = b.match(/<(?:\w+:)?Amt[^>]*Ccy="SEK"[^>]*>([^<]+)</);
    const ore = amt ? toOre(amt[1]!) : null;
    const date = b.match(/<(?:\w+:)?Dt>\s*(?:<(?:\w+:)?(?:Dt|DtTm)>)?\s*(\d{4}-\d{2}-\d{2})/)?.[1];
    if (ore === null || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    balances.push({ date, balanceOre: (tag(b, 'CdtDbtInd') === 'DBIT' ? -1 : 1) * ore });
  }
  const fr = tag(tag(xml, 'FrToDt') ?? '', 'FrDtTm')?.slice(0, 10) ?? tag(tag(xml, 'FrToDt') ?? '', 'FrDt');
  const to = tag(tag(xml, 'FrToDt') ?? '', 'ToDtTm')?.slice(0, 10) ?? tag(tag(xml, 'FrToDt') ?? '', 'ToDt');
  const period = fr && to && ISO.test(fr) && ISO.test(to) ? { from: fr, to } : undefined;
  // Ingående saldo (OPBD eller PRCD) gäller vid dagens början, alltså slutet av dagen före.
  let opening: DayBalance | undefined;
  for (const b of tags(xml, 'Bal')) {
    const code = tag(tag(b, 'Tp') ?? '', 'Cd');
    if (code !== 'OPBD' && code !== 'PRCD') continue;
    const amt = b.match(/<(?:\w+:)?Amt[^>]*Ccy="SEK"[^>]*>([^<]+)</);
    const ore = amt ? toOre(amt[1]!) : null;
    const date = b.match(/<(?:\w+:)?Dt>\s*(?:<(?:\w+:)?(?:Dt|DtTm)>)?\s*(\d{4}-\d{2}-\d{2})/)?.[1];
    if (ore === null || !date) continue;
    opening = { date: code === 'OPBD' ? dayBefore(date) : date, balanceOre: (tag(b, 'CdtDbtInd') === 'DBIT' ? -1 : 1) * ore };
  }
  return { format: 'camt053', lines, skipped, balances, period, opening };
}

const DATE_COLS = ['bokföringsdag', 'bokföringsdatum', 'bokförd', 'bokföringsdatum', 'datum', 'transaktionsdag', 'transaktionsdatum', 'reskontradatum'];
const AMOUNT_COLS = ['belopp', 'belopp sek', 'summa', 'amount'];
const TEXT_COLS = ['beskrivning', 'text', 'text/mottagare', 'rubrik', 'transaktion', 'namn', 'specifikation', 'meddelande'];
const REF_COLS = ['referens', 'ocr', 'meddelande', 'verifikationsnummer'];
const BALANCE_COLS = ['bokfört saldo', 'saldo', 'saldo sek', 'behållning', 'balance'];

/**
 * CSV från internetbanken. Rubrikraden letas upp (bankerna har ibland rader ovanför den).
 * Klarar semikolon, komma och tabb, decimalkomma och mellanslag som tusentalsavgränsare.
 */
export function parseCsv(text: string): ParsedStatement {
  const raw = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const delim = [';', '\t', ','].map((d) => ({ d, n: raw.slice(0, 10).reduce((s, l) => s + splitRow(l, d).length, 0) })).sort((a, b) => b.n - a.n)[0]!.d;
  const rows = raw.map((l) => splitRow(l, delim).map((c) => c.trim()));
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const find = (h: string[], names: string[]) => {
    for (const n of names) {
      const i = h.findIndex((c) => norm(c) === n);
      if (i >= 0) return i;
    }
    return -1;
  };
  const headerAt = rows.findIndex((r) => find(r, DATE_COLS) >= 0 && find(r, AMOUNT_COLS) >= 0);
  if (headerAt < 0) throw new Error('Hittar inte kolumnerna för datum och belopp. Exportera kontoutdraget som CSV eller camt.053 (ISO 20022).');
  const h = rows[headerAt]!;
  const di = find(h, DATE_COLS);
  const ai = find(h, AMOUNT_COLS);
  const ti = find(h, TEXT_COLS);
  const ri = find(h.map((c, i) => (i === ti ? '' : c)), REF_COLS);
  const bi = find(h, BALANCE_COLS);
  const lines: BankLine[] = [];
  const skipped: ParsedStatement['skipped'] = [];
  rows.slice(headerAt + 1).forEach((r, k) => {
    const row = headerAt + k + 2;
    const date = toDate(r[di] ?? '');
    const ore = toOre(r[ai] ?? '');
    if (!date) return skipped.push({ row, reason: `Ogiltigt datum "${r[di] ?? ''}"` });
    if (ore === null) return skipped.push({ row, reason: `Ogiltigt belopp "${r[ai] ?? ''}"` });
    if (ore === 0) return skipped.push({ row, reason: 'Beloppet är noll' });
    const bal = bi >= 0 && r[bi] ? toOre(r[bi]!) : null;
    lines.push({ date, amountOre: ore, text: (ti >= 0 ? r[ti] : '') || '(ingen text)', reference: ri >= 0 && r[ri] ? r[ri] : undefined, ...(bal !== null ? { balanceOre: bal } : {}) });
  });
  // Swedbank m.fl. skriver perioden på en rad ovanför rubrikraden: "Period 2026-12-01 – 2026-12-31".
  const pm = text.slice(0, 2000).match(/Period\s+(\d{4}-\d{2}-\d{2})\s*[–-]\s*(\d{4}-\d{2}-\d{2})/);
  const period = pm ? { from: pm[1]!, to: pm[2]! } : undefined;
  return { format: 'csv', lines, skipped, balances: dayEndBalances(lines), period, opening: openingFromLines(lines, period) };
}

function splitRow(line: string, d: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
    } else if (c === d && !q) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

/** "-1 234,50", "1234.5", "−249,00 kr" → öre. Null om det inte är ett belopp. */
export function toOre(s: string): number | null {
  let t = s.replace(/−/g, '-').replace(/kr|sek/gi, '').replace(/[\s ]/g, '');
  if (!/^[+-]?[\d.,]+$/.test(t)) return null;
  const neg = t.startsWith('-');
  t = t.replace(/^[+-]/, '');
  const lastSep = Math.max(t.lastIndexOf(','), t.lastIndexOf('.'));
  let whole = t;
  let frac = '';
  if (lastSep >= 0 && t.length - lastSep - 1 <= 2) {
    whole = t.slice(0, lastSep);
    frac = t.slice(lastSep + 1);
  }
  // Tusentalsavgränsare bara i grupper om tre: "1.234,00" men inte "1,2,3".
  if (/[.,]/.test(whole) && !/^\d{1,3}([.,]\d{3})+$/.test(whole)) return null;
  whole = whole.replace(/[.,]/g, '');
  if (!/^\d+$/.test(whole || '0') || !/^\d{0,2}$/.test(frac)) return null;
  const v = Number(whole || '0') * 100 + Number(frac.padEnd(2, '0') || '0');
  return Number.isSafeInteger(v) ? (neg ? -v : v) : null;
}

function toDate(s: string): string | null {
  const t = s.trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
  if (m) return `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  return null;
}

/**
 * Fingeravtryck så att samma rad inte läses in två gånger när kontoutdrag överlappar.
 * Bankens eget id används när det finns. Annars datum, belopp och text, plus vilken
 * likadan rad i ordningen det är (två kaffe à 45 kr samma dag är två rader).
 */
export function fingerprints(lines: BankLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    if (l.bankRef) return 'ref:' + l.bankRef;
    const base = `${l.date}|${l.amountOre}|${l.text.toUpperCase().replace(/\s+/g, ' ')}|${l.reference ?? ''}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return 'h:' + createHash('sha256').update(`${base}|${n}`).digest('hex').slice(0, 32);
  });
}

/* ---------- Matchning ---------- */

const STOP = new Set(['AB', 'HB', 'KB', 'AKTIEBOLAG', 'SVERIGE', 'SWEDEN', 'BG', 'PG', 'KORTKOP', 'KORT', 'BETALNING', 'LON', 'OCH', 'THE', 'SE', 'STO', 'STOCKHOLM', 'GOTEBORG', 'MALMO', 'BANKGIRO', 'PLUSGIRO', 'OVERFORING', 'INSATTNING', 'UTTAG']);
/** Ord i ett namn eller en banktext, utan å, ä, ö och accenter (bankerna tar ofta bort dem). */
export function nameTokens(s: string): string[] {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').split(/\s+/)
    .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t));
}
/** Leverantörens namn syns i bankens text (minst ett ord på fyra bokstäver eller två ord). */
export function nameMatches(bankText: string, name: string): boolean {
  const bank = new Set(nameTokens(bankText));
  const hits = nameTokens(name).filter((t) => bank.has(t) || [...bank].some((b) => b.length >= 5 && (t.startsWith(b) || b.startsWith(t))));
  return hits.some((t) => t.length >= 4) || hits.length >= 2;
}

const digits = (s?: string | null) => (s ?? '').replace(/\D/g, '');
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/** Bokförd leverantörsfaktura som inte är betald. */
export interface OpenPayable {
  invoiceId: string;
  supplierName: string;
  invoiceNo: string;
  ocr?: string | null;
  totalOre: number;
  invoiceDate: string;
  dueDate?: string | null;
}

/** Obetald kundfaktura i huvudboken, i kronor. */
export interface OpenReceivable {
  number: string;
  customer: string;
  ocr?: string | null;
  balanceOre: number;
  dueDate: string;
}

/** Kvitto som betalades med företagets kort och ännu inte är kopplat till en bankrad. */
export interface OpenCardReceipt {
  invoiceId: string;
  supplierName: string;
  totalOre: number;
  date: string;
}

export interface BankRule {
  id: string;
  pattern: string;
  direction: 'in' | 'out';
  account: number;
  vatRate: number;
  mode: 'suggest' | 'auto' | 'paused';
  approved: boolean;
}

/** Kreditkort vars faktura betalas från företagskontot. Mönstret är texten på bankens utdrag. */
export interface CardToPay { cardId: string; pattern: string }

/** Betalning av kortfakturan som redan bokförts från företagskontot. */
export interface CardPaymentMade { bankTransactionId: string; amountOre: number; date: string }

export type BankMatch =
  | { kind: 'supplier_payment'; invoiceId: string; sure: boolean; why: string }
  | { kind: 'card_payment'; cardId: string; bankTransactionId?: string; sure: boolean; why: string }
  | { kind: 'receipt'; invoiceId: string; sure: boolean; why: string }
  | { kind: 'rule'; ruleId: string; sure: boolean; why: string }
  | { kind: 'customer_payment'; invoiceNumber: string; sure: boolean; why: string }
  | { kind: 'none'; why: string };

/** Antal dagar ett kortköp kan dras efter kvittots datum. */
export const CARD_DELAY_DAYS = 7;
/** Inbetalningen syns på kortets utdrag från två dagar före till tio dagar efter betalningen från banken. */
export const CARD_PAYMENT_DAYS = { before: 2, after: 10 };

export interface MatchContext {
  payables: OpenPayable[];
  receipts: OpenCardReceipt[];
  rules: BankRule[];
  /** Företagskontot: kreditkort vars faktura kan betalas härifrån. */
  cardsToPay?: CardToPay[];
  /** Kortets utdrag: betalningar till kortet som bokförts från företagskontot. */
  cardPaymentsMade?: CardPaymentMade[];
  /** Satt när raden kommer från ett kortutdrag. */
  cardId?: string;
  /** Obetalda kundfakturor, för inbetalningar till företagskontot. */
  receivables?: OpenReceivable[];
}

/**
 * Hittar vad en bankrad motsvarar. "sure" betyder att den kan hanteras utan människa
 * (om övriga villkor som beloppsgräns tillåter). Hellre ingen träff än en gissning:
 * flera möjliga kandidater ger alltid granskning.
 */
export function matchBankLine(l: BankLine, c: MatchContext): BankMatch {
  if (l.amountOre < 0) {
    const amount = -l.amountOre;
    // 1. Betalning av leverantörsfaktura. OCR eller fakturanummer i referensen är säkrast.
    const sameAmount = c.payables.filter((p) => p.totalOre === amount);
    const ref = digits(l.reference) || '';
    const byRef = sameAmount.filter((p) => (p.ocr && ref && digits(p.ocr) === ref) || (ref && digits(p.invoiceNo) === ref));
    if (byRef.length === 1) return { kind: 'supplier_payment', invoiceId: byRef[0]!.invoiceId, sure: true, why: 'Samma belopp och OCR/fakturanummer' };
    const byName = sameAmount.filter((p) => nameMatches(l.text, p.supplierName));
    if (byName.length === 1) return { kind: 'supplier_payment', invoiceId: byName[0]!.invoiceId, sure: true, why: 'Samma belopp och leverantörens namn i banktexten' };
    // Betalning av kreditkortets faktura: en överföring till kortets skuldkonto.
    const text = `${l.text} ${l.reference ?? ''}`.toUpperCase();
    const cards = (c.cardsToPay ?? []).filter((k) => text.includes(k.pattern.toUpperCase()));
    if (cards.length === 1) return { kind: 'card_payment', cardId: cards[0]!.cardId, sure: true, why: `Kortfakturan ("${cards[0]!.pattern}" i banktexten)` };
    if (cards.length > 1) return { kind: 'none', why: 'Flera kort passar banktexten' };
    // 2. Kortköp med kvitto.
    const rec = c.receipts.filter((r) => r.totalOre === amount && daysBetween(r.date, l.date) >= 0 && daysBetween(r.date, l.date) <= CARD_DELAY_DAYS);
    const recByName = rec.filter((r) => nameMatches(l.text, r.supplierName));
    if (recByName.length === 1) return { kind: 'receipt', invoiceId: recByName[0]!.invoiceId, sure: true, why: 'Kvitto med samma belopp och namn' };
    // 3. Bankregel (avgifter, skattekonto och liknande utan underlag).
    const rule = ruleFor(l, c.rules);
    if (rule) return rule;
    // Svagare träffar: förslag till granskning, aldrig automatiskt.
    if (byRef.length + byName.length > 1) return { kind: 'none', why: 'Flera obetalda fakturor passar' };
    if (sameAmount.length === 1) return { kind: 'supplier_payment', invoiceId: sameAmount[0]!.invoiceId, sure: false, why: 'Samma belopp, men namn och OCR syns inte i banktexten' };
    if (rec.length === 1) return { kind: 'receipt', invoiceId: rec[0]!.invoiceId, sure: false, why: 'Kvitto med samma belopp, men annat namn' };
    if (recByName.length > 1 || rec.length > 1) return { kind: 'none', why: 'Flera kvitton passar' };
    return { kind: 'none', why: 'Inget underlag hittat' };
  }
  // Kortets utdrag: inbetalningen från företagskontot är redan bokförd där.
  if (c.cardId) {
    const pays = (c.cardPaymentsMade ?? []).filter((p) => p.amountOre === l.amountOre
      && daysBetween(p.date, l.date) >= -CARD_PAYMENT_DAYS.before && daysBetween(p.date, l.date) <= CARD_PAYMENT_DAYS.after);
    if (pays.length === 1) return { kind: 'card_payment', cardId: c.cardId, bankTransactionId: pays[0]!.bankTransactionId, sure: true, why: 'Betalningen från företagskontot, samma belopp' };
    if (pays.length > 1) return { kind: 'none', why: 'Flera betalningar från företagskontot passar' };
  }
  if (!c.cardId && c.receivables?.length) {
    const m = matchReceivable(l, c.receivables);
    if (m?.kind === 'customer_payment' && m.sure) return m;
    const rule = ruleFor(l, c.rules);
    if (rule) return rule;
    if (m) return m;
  }
  return ruleFor(l, c.rules) ?? { kind: 'none', why: c.cardId ? 'Återbetalning eller inbetalning utan motsvarande betalning från företagskontot' : 'Inbetalning utan regel' };
}

/**
 * Inbetalning från en kund: samma belopp som det som återstår på fakturan. OCR eller fakturanummer
 * i referensen, eller kundens namn i texten, gör träffen säker. Bara samma belopp blir ett förslag.
 */
export function matchReceivable(l: BankLine, open: OpenReceivable[]): Extract<BankMatch, { kind: 'customer_payment' | 'none' }> | null {
  const same = open.filter((r) => r.balanceOre === l.amountOre);
  if (!same.length) return null;
  const refs = [digits(l.reference), ...(`${l.text} ${l.reference ?? ''}`.match(/\d{3,}/g) ?? [])].filter(Boolean);
  const byRef = same.filter((r) => refs.some((x) => (r.ocr && digits(r.ocr) === x) || digits(r.number) === x));
  if (byRef.length === 1) return { kind: 'customer_payment', invoiceNumber: byRef[0]!.number, sure: true, why: 'Samma belopp och OCR/fakturanummer' };
  const byName = same.filter((r) => nameMatches(l.text, r.customer));
  if (byName.length === 1 && byRef.length === 0) return { kind: 'customer_payment', invoiceNumber: byName[0]!.number, sure: true, why: 'Samma belopp och kundens namn i banktexten' };
  if (byRef.length > 1 || byName.length > 1) return { kind: 'none', why: 'Flera kundfakturor passar' };
  if (same.length === 1) return { kind: 'customer_payment', invoiceNumber: same[0]!.number, sure: false, why: `Samma belopp som faktura ${same[0]!.number} till ${same[0]!.customer}, men namn och OCR syns inte` };
  return { kind: 'none', why: 'Flera kundfakturor har samma belopp' };
}

/** Kontering när kortfakturan betalas: kortets skuldkonto mot banken. */
export function cardPaymentLines(amountOre: number, bankAccount: number, cardAccount: number): VoucherLine[] {
  if (amountOre >= 0) throw new Error('En betalning till kortet är pengar ut från banken');
  return [
    { account: cardAccount, debitOre: -amountOre, creditOre: 0 },
    { account: bankAccount, debitOre: 0, creditOre: -amountOre },
  ];
}

function ruleFor(l: BankLine, rules: BankRule[]): BankMatch | null {
  const dir = l.amountOre < 0 ? 'out' : 'in';
  const text = `${l.text} ${l.reference ?? ''}`.toUpperCase();
  const hits = rules.filter((r) => r.direction === dir && r.mode !== 'paused' && text.includes(r.pattern.toUpperCase()));
  if (hits.length === 0) return null;
  // Två regler med olika konton för samma rad: en människa avgör.
  if (new Set(hits.map((h) => `${h.account}/${h.vatRate}`)).size > 1) return { kind: 'none', why: `Flera bankregler passar (${hits.map((h) => h.pattern).join(', ')})` };
  const r = hits.sort((a, b) => b.pattern.length - a.pattern.length)[0]!;
  return { kind: 'rule', ruleId: r.id, sure: r.mode === 'auto' && r.approved, why: `Bankregel "${r.pattern}"` };
}

/**
 * Kontering för en bankrad utan underlag. Pengar ut: kostnad (netto) och ingående moms mot banken.
 * Pengar in: banken mot kontot, utan moms (moms på inbetalningar kräver en faktura).
 */
export function bankLines(amountOre: number, bankAccount: number, account: number, vatRate: number): VoucherLine[] {
  if (amountOre === 0) throw new Error('Beloppet är noll');
  if (amountOre > 0) {
    if (vatRate !== 0) throw new Error('Moms på en inbetalning bokförs via kundfakturan, inte via banken');
    return [
      { account: bankAccount, debitOre: amountOre, creditOre: 0 },
      { account, debitOre: 0, creditOre: amountOre },
    ];
  }
  const total = -amountOre;
  const vat = vatRate > 0 ? Math.round((total * vatRate) / (100 + vatRate)) : 0;
  return [
    { account, debitOre: total - vat, creditOre: 0 },
    { account: ACCOUNTS.inputVat, debitOre: vat, creditOre: 0 },
    { account: bankAccount, debitOre: 0, creditOre: total },
  ].filter((x) => x.debitOre !== 0 || x.creditOre !== 0);
}
