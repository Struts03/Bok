import { formatSek, vatOn } from './money.js';
import type { Check, Decision, DecisionContext, InvoiceFacts, Outcome } from './types.js';

/**
 * Beslutstabellen. Varje kod som kan underkännas har ett fast utfall.
 * Strängaste utfallet vinner: block > ask_customer > consultant > auto.
 * AI-konfidens används bara som en av kontrollerna och kan aldrig ensam ge auto.
 */
export const OUTCOME_BY_CODE: Record<string, Outcome> = {
  DUPLICATE_CERTAIN: 'block',
  WRONG_BUYER: 'block',
  PERIOD_LOCKED: 'block',
  BANK_DETAILS_CHANGED: 'block',
  SUM_MISMATCH: 'block',
  MISSING_INVOICE_FIELDS: 'ask_customer',
  EXTRACTION_UNCERTAIN_PHOTO: 'ask_customer',
  EXTRACTION_UNCERTAIN: 'consultant',
  UNKNOWN_SUPPLIER: 'consultant',
  NO_RULE: 'consultant',
  RULE_NOT_AUTO: 'consultant',
  VAT_DEVIATION: 'consultant',
  MULTIPLE_VAT_RATES: 'consultant',
  FOREIGN_CURRENCY: 'consultant',
  CREDIT_NOTE: 'consultant',
  REPRESENTATION: 'consultant',
  RECEIPT_NEGATIVE: 'consultant',
  OVER_CLIENT_LIMIT: 'consultant',
  OVER_RULE_LIMIT: 'consultant',
  AMOUNT_ANOMALY: 'consultant',
  POSSIBLE_DUPLICATE: 'consultant',
};

const RANK: Record<Outcome, number> = { auto: 0, consultant: 1, ask_customer: 2, block: 3 };

/** Toleransen för momsavrundning, i öre. */
export const VAT_TOLERANCE_ORE = 100;
export const ANOMALY_FACTOR = 3;

const KEY_FIELDS = ['supplierOrgnr', 'invoiceNo', 'invoiceDate', 'netOre', 'vatOre', 'totalOre'];
/** Ett kvitto saknar ofta nummer. Då används datum och belopp, och numret är inget nyckelfält. */
const RECEIPT_KEY_FIELDS = KEY_FIELDS.filter((k) => k !== 'invoiceNo');
/** Under den här säkerheten räknas ett fält på ett foto som oläsligt, och kunden får frågan. */
export const PHOTO_UNREADABLE = 0.7;
/** Representation: momsavdraget är begränsat, så sådant bokförs aldrig automatiskt. */
const REPRESENTATION_ACCOUNTS = [6071, 6072];

function onlyDigits(s?: string | null) {
  return (s ?? '').replace(/\D/g, '');
}

const FIELD_LABEL: Record<string, string> = {
  supplierOrgnr: 'säljarens org.nr', invoiceNo: 'fakturanummer', invoiceDate: 'fakturadatum', netOre: 'netto', vatOre: 'moms', totalOre: 'att betala',
};

export function runChecks(f: InvoiceFacts, ctx: DecisionContext): Check[] {
  const c: Check[] = [];
  const add = (code: string, ok: boolean, okMsg: string, failMsg: string) =>
    c.push({ code, level: ok ? 'ok' : 'fail', message: ok ? okMsg : failMsg });

  add('DUPLICATE_CERTAIN', ctx.duplicate !== 'certain', 'Ingen dubblett på org.nr och fakturanummer', 'Fakturan finns redan');
  if (ctx.duplicate !== 'certain') {
    add('POSSIBLE_DUPLICATE', ctx.duplicate !== 'possible', 'Ingen liknande faktura', 'Liknar en befintlig faktura (samma leverantör, datum och belopp)');
  }

  if (f.buyerOrgnr) {
    add('WRONG_BUYER', onlyDigits(f.buyerOrgnr) === onlyDigits(ctx.client.orgnr), `Köpare ${f.buyerOrgnr} är klienten`, `Köpare ${f.buyerOrgnr} är inte klienten (${ctx.client.orgnr})`);
  } else if (f.kind !== 'receipt') {
    // Ett kvitto har ingen köpare. En faktura ska ha det.
    c.push({ code: 'BUYER_MISSING', level: 'warn', message: 'Köparens org.nr saknas på fakturan' });
  }

  const locked = !!ctx.lockedThrough && f.invoiceDate <= ctx.lockedThrough;
  add('PERIOD_LOCKED', !locked, 'Perioden är öppen', `Perioden är låst till och med ${ctx.lockedThrough}`);

  add('SUM_MISMATCH', f.netOre + f.vatOre === f.totalOre,
    `Summa ${formatSek(f.netOre)} + ${formatSek(f.vatOre)} = ${formatSek(f.totalOre)}`,
    `Netto ${formatSek(f.netOre)} + moms ${formatSek(f.vatOre)} ≠ totalt ${formatSek(f.totalOre)}`);

  const receipt = f.kind === 'receipt';
  const missing = [
    ['fakturanummer', receipt ? 'kvitto' : f.invoiceNo], [receipt ? 'datum' : 'fakturadatum', f.invoiceDate], ['säljarens org.nr', f.supplierOrgnr],
    ['säljarens namn', f.supplierName],
  ].filter(([, v]) => !v).map(([n]) => n);
  if (f.currency === 'SEK' && f.vatOre !== 0 && f.vatRates.length === 0) missing.push('momssats');
  add('MISSING_INVOICE_FIELDS', missing.length === 0, 'Uppgifter för momsavdrag finns', `Saknar ${missing.join(', ')}`);

  const keys = receipt ? RECEIPT_KEY_FIELDS : KEY_FIELDS;
  const weak = f.fields.filter((x) => keys.includes(x.name) && (!x.hasSource || !x.methodsAgree || x.confidence < ctx.minFieldConfidence));
  const missingKey = keys.filter((k) => !f.fields.some((x) => x.name === k));
  const uncertain = weak.length > 0 || missingKey.length > 0;
  // Ett foto som bara är läst av en metod går till granskning. Kunden får frågan först när fotot faktiskt är svårläst.
  const unreadable = missingKey.length > 0 || weak.some((x) => !x.methodsAgree || x.confidence < PHOTO_UNREADABLE);
  add(f.channel === 'photo' && unreadable ? 'EXTRACTION_UNCERTAIN_PHOTO' : 'EXTRACTION_UNCERTAIN', !uncertain,
    'Alla nyckelfält har källa och samstämmig tolkning',
    `Osäker tolkning: ${[...weak.map((x) => x.name), ...missingKey].map((n) => FIELD_LABEL[n] ?? n).join(', ')}`);

  if (f.kind === 'credit_note') c.push({ code: 'CREDIT_NOTE', level: 'fail', message: 'Kreditfakturor bokförs inte automatiskt ännu' });
  if (receipt) add('RECEIPT_NEGATIVE', f.totalOre > 0, 'Kvittot gäller ett köp', 'Kvittot har ett negativt belopp (retur)');

  add('FOREIGN_CURRENCY', f.currency === 'SEK', 'Valuta SEK', `Valuta ${f.currency}`);
  add('MULTIPLE_VAT_RATES', f.vatRates.length <= 1, 'En momssats', `Flera momssatser: ${f.vatRates.join(', ')} %`);

  add('UNKNOWN_SUPPLIER', !!ctx.supplier, 'Leverantören finns i registret', 'Ny leverantör');
  if (ctx.supplier && !receipt) {
    const changed = !!ctx.supplier.bankgiro && !!f.bankgiro && onlyDigits(ctx.supplier.bankgiro) !== onlyDigits(f.bankgiro);
    add('BANK_DETAILS_CHANGED', !changed, 'Bankgiro stämmer med registret', `Bankgiro ${f.bankgiro} skiljer sig från registret (${ctx.supplier.bankgiro})`);
  }

  const rule = ctx.rule;
  if (!rule) {
    c.push({ code: 'NO_RULE', level: 'fail', message: 'Ingen godkänd regel för leverantören' });
  } else {
    if (REPRESENTATION_ACCOUNTS.includes(rule.account)) c.push({ code: 'REPRESENTATION', level: 'fail', message: `Konto ${rule.account} är representation. Momsavdraget är begränsat` });
    add('RULE_NOT_AUTO', rule.mode === 'auto', `Regel v${rule.version} är i läge auto`, `Regel v${rule.version} är i läge ${rule.mode}`);
    const rate = f.vatRates[0] ?? rule.vatRate;
    const expected = vatOn(f.netOre, rule.vatRate);
    const vatOk = rate === rule.vatRate && Math.abs(expected - f.vatOre) <= VAT_TOLERANCE_ORE;
    add('VAT_DEVIATION', vatOk, `Moms ${rule.vatRate} % av netto`, `Moms ${formatSek(f.vatOre)} (${rate} %) avviker från regeln (${rule.vatRate} %, väntat ${formatSek(expected)})`);
    if (rule.limitOre != null) {
      add('OVER_RULE_LIMIT', Math.abs(f.totalOre) <= rule.limitOre, 'Under regelns beloppsgräns', `Över regelns gräns ${formatSek(rule.limitOre)}`);
    }
  }

  add('OVER_CLIENT_LIMIT', Math.abs(f.totalOre) <= ctx.client.autoLimitOre, 'Under klientens beloppsgräns', `Över klientens gräns ${formatSek(ctx.client.autoLimitOre)}`);

  if (ctx.supplierMedianOre && ctx.supplierMedianOre > 0) {
    add('AMOUNT_ANOMALY', Math.abs(f.totalOre) <= ctx.supplierMedianOre * ANOMALY_FACTOR, 'Beloppet är normalt för leverantören',
      `Beloppet är mer än ${ANOMALY_FACTOR} gånger leverantörens median (${formatSek(ctx.supplierMedianOre)})`);
  }

  return c;
}

export function decide(f: InvoiceFacts, ctx: DecisionContext): Decision {
  const checks = runChecks(f, ctx);
  const failing = checks.filter((x) => x.level === 'fail');
  let outcome: Outcome = 'auto';
  for (const x of failing) {
    const o = OUTCOME_BY_CODE[x.code];
    if (!o) throw new Error(`Okänd kontrollkod ${x.code}`);
    if (RANK[o] > RANK[outcome]) outcome = o;
  }
  const reasons = failing
    .map((x) => x.code)
    .sort((a, b) => RANK[OUTCOME_BY_CODE[b]!] - RANK[OUTCOME_BY_CODE[a]!]);
  return { outcome, reasons, checks };
}
