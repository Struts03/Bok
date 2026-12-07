/**
 * Stämmer av metoderna mot varandra. Resultatet är fakta för fakturan och en källa per fält och metod.
 * Beslutstabellen avgör sedan: ett nyckelfält som bara en metod hittat, som metoderna är oense om
 * eller som saknar plats i dokumentet går aldrig automatiskt.
 */
import type { InvoiceFacts } from '../domain/types.js';
import type { FieldSource } from '../services/invoices.js';
import type { Candidate, DocType, FieldName, MethodResult } from './types.js';

export type ExtractedFacts = Omit<InvoiceFacts, 'channel' | 'fields'>;

export type ExtractionOutcome =
  | { kind: 'invoice'; docType: 'supplier_invoice' | 'credit_note' | 'receipt'; facts: ExtractedFacts; sources: FieldSource[]; notes: string[] }
  | { kind: 'needs_human'; docType: DocType | null; reason: string; sources: FieldSource[]; notes: string[] };

/** Fält som bara en metod hittat får aldrig nå gränsen för automatik (0,9). */
export const SINGLE_METHOD_CAP = 0.85;
export const DERIVED_METHOD = 'beräknad';

const AMOUNTS: FieldName[] = ['netOre', 'vatOre', 'totalOre'];
const REQUIRED: Array<[FieldName, string]> = [['supplierOrgnr', 'säljarens org.nr'], ['invoiceNo', 'fakturanummer'], ['invoiceDate', 'fakturadatum'], ['totalOre', 'belopp att betala'], ['vatOre', 'moms']];
const RECEIPT_REQUIRED: Array<[FieldName, string]> = [['supplierOrgnr', 'säljarens org.nr'], ['invoiceDate', 'datum'], ['totalOre', 'totalbelopp'], ['vatOre', 'moms']];
const OTHER_TYPES: Record<string, string> = {
  reminder: 'Betalningspåminnelse. Bokförs inte, men bör kopplas till fakturan den gäller',
  customer_invoice: 'Kundfaktura (klienten är säljare). Hanteras inte automatiskt ännu',
  statement: 'Kontoutdrag eller saldobesked',
  contract: 'Avtal, offert eller orderbekräftelse. Inget att bokföra',
  not_accounting: 'Inget bokföringsunderlag',
  unreadable: 'Dokumentet gick inte att läsa',
};
const digits = (s?: string) => (s ?? '').replace(/\D/g, '');
const VAT_RATES = [25, 12, 6];

/**
 * requireTwoMethods (standard): ett fält som bara en metod hittat får högst SINGLE_METHOD_CAP,
 * även om bara en metod kördes. Då går fakturan till granskning i stället för automatik.
 */
export function reconcile(results: MethodResult[], ctx: { clientOrgnr?: string; requireTwoMethods?: boolean } = {}): ExtractionOutcome {
  const notes = results.flatMap((r) => r.notes.map((n) => `${r.method}: ${n}`));
  const sources: FieldSource[] = [];
  const need = ctx.requireTwoMethods === false ? 1 : 2;

  // Dokumenttyp: alla metoder som svarat måste vara överens.
  const types = [...new Set(results.map((r) => r.docType).filter((t): t is DocType => !!t))];
  let docType: DocType | null = types.length === 1 ? types[0]! : null;

  // Kreditfakturor har negativa belopp hos oss, oavsett hur de är tryckta.
  const credit = docType === 'credit_note';
  const cands = new Map<FieldName, Array<Candidate & { method: string }>>();
  for (const r of results) {
    for (const [name, c] of Object.entries(r.fields) as Array<[FieldName, Candidate]>) {
      let value = c.value;
      if (credit && AMOUNTS.includes(name)) value = String(-Math.abs(Number(value)));
      if (name === 'invoiceNo' || name === 'creditForInvoiceNo') value = value.trim().replace(/\s+/g, '');
      cands.set(name, [...(cands.get(name) ?? []), { ...c, value, method: r.method }]);
    }
  }

  const chosen: Partial<Record<FieldName, string>> = {};
  for (const [name, cs] of cands) {
    const single = new Set(cs.map((c) => c.method)).size < need;
    for (const c of cs) {
      sources.push({ name, value: c.value, page: c.page, bbox: c.bbox, sourceText: c.sourceText, method: c.method, confidence: single ? Math.min(c.confidence, SINGLE_METHOD_CAP) : c.confidence });
    }
    // Värdet för fakturan: det med källa och högst säkerhet. Vid lika vinner den första metoden (textlagret).
    const best = [...cs].sort((a, b) => Number(!!b.bbox) - Number(!!a.bbox) || b.confidence - a.confidence)[0]!;
    chosen[name] = best.value;
    const vals = new Set(cs.map((c) => c.value));
    if (vals.size > 1) notes.push(`Metoderna är oense om ${name}: ${cs.map((c) => `${c.method}=${c.value}`).join(', ')}`);
  }

  // Säljaren är klienten själv: då är det en kundfaktura, inte en leverantörsfaktura.
  if (ctx.clientOrgnr && chosen.supplierOrgnr && digits(chosen.supplierOrgnr) === digits(ctx.clientOrgnr)) docType = 'customer_invoice';

  if (!docType) {
    const reason = types.length > 1
      ? `Metoderna är oense om dokumenttyp: ${results.map((r) => `${r.method}=${r.docType ?? '?'}`).join(', ')}`
      : 'Kunde inte avgöra vad det är för dokument';
    return { kind: 'needs_human', docType: null, reason, sources, notes };
  }
  if (docType !== 'supplier_invoice' && docType !== 'credit_note' && docType !== 'receipt') {
    return { kind: 'needs_human', docType, reason: OTHER_TYPES[docType] ?? docType, sources, notes };
  }

  // Netto som inte står tryckt får räknas fram, men utan källa i dokumentet.
  if (chosen.netOre == null && chosen.totalOre != null && chosen.vatOre != null) {
    chosen.netOre = String(Number(chosen.totalOre) - Number(chosen.vatOre));
    sources.push({ name: 'netOre', value: chosen.netOre, method: DERIVED_METHOD, confidence: SINGLE_METHOD_CAP });
    notes.push('Netto står inte på fakturan, räknat som totalt minus moms');
  }
  if (!chosen.vatRates && chosen.netOre && chosen.vatOre && Number(chosen.netOre) !== 0) {
    const r = VAT_RATES.find((p) => Math.abs((Number(chosen.vatOre) / Number(chosen.netOre)) * 100 - p) < 0.1);
    if (r) {
      chosen.vatRates = String(r);
      sources.push({ name: 'vatRates', value: String(r), method: DERIVED_METHOD, confidence: SINGLE_METHOD_CAP });
    } else if (Number(chosen.vatOre) === 0) chosen.vatRates = '0';
  }

  const receipt = docType === 'receipt';
  const missing = (receipt ? RECEIPT_REQUIRED : REQUIRED).filter(([k]) => !chosen[k]).map(([, label]) => label);
  if (missing.length) return { kind: 'needs_human', docType, reason: `Hittade inte ${missing.join(', ')}`, sources, notes };
  // Kvitto utan nummer: datum och belopp identifierar det. Samma fil två gånger stoppas redan av kontrollsumman.
  if (receipt && !chosen.invoiceNo) {
    chosen.invoiceNo = `${chosen.invoiceDate}/${chosen.totalOre}`;
    sources.push({ name: 'invoiceNo', value: chosen.invoiceNo, method: DERIVED_METHOD, confidence: SINGLE_METHOD_CAP });
    notes.push('Kvittonummer saknas, datum och belopp används som id');
  }

  const facts: ExtractedFacts = {
    kind: docType === 'credit_note' ? 'credit_note' : receipt ? 'receipt' : 'invoice',
    supplierOrgnr: chosen.supplierOrgnr!,
    supplierName: chosen.supplierName ?? '',
    invoiceNo: chosen.invoiceNo!,
    creditForInvoiceNo: chosen.creditForInvoiceNo,
    invoiceDate: chosen.invoiceDate!,
    dueDate: chosen.dueDate,
    currency: chosen.currency ?? 'SEK',
    netOre: Number(chosen.netOre),
    vatOre: Number(chosen.vatOre),
    totalOre: Number(chosen.totalOre),
    vatRates: chosen.vatRates ? chosen.vatRates.split(',').map(Number).filter((n) => n > 0) : [],
    buyerOrgnr: chosen.buyerOrgnr,
    bankgiro: chosen.bankgiro,
    ocr: chosen.ocr,
  };
  return { kind: 'invoice', docType, facts, sources, notes };
}
