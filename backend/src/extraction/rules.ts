/**
 * Metod 1: deterministisk tolkning av textlagret med svenska etiketter.
 * Läser bara det som står tryckt bredvid eller under en känd etikett. Gissar aldrig.
 */
import { AMOUNT_RE, DATE_RE, bankgiroValid, normBankgiro, normOrgnr, orgnrValid, parseAmount, parseDate } from './swedish.js';
import { subBox, type BBox, type Segment, type TextLayer } from './textlayer.js';
import type { Candidate, DocType, FieldName, MethodResult } from './types.js';

export const RULES_METHOD = 'textlager';
const SURE = 0.97;

type Hit = { value: string; start: number; length: number };
type Extractor = (text: string) => Hit | null;

const L = (src: string) => new RegExp(`(?<![\\p{L}\\d])(?:${src})(?![\\p{L}])`, 'iu');

const LABELS = {
  invoiceNo: [L('fakturanummer|fakturanr\\.?|faktura\\s?nr\\.?|fakt\\.?\\s?nr\\.?|invoice\\s?(?:no|number)\\.?'), L('kvittonummer|kvittonr\\.?|kvitto\\s?nr\\.?|kvitto\\s?#|transaktionsnr\\.?|trans\\.?\\s?nr\\.?')],
  creditFor: [L('avser\\s+faktura(?:nummer|\\s?nr\\.?)?|kreditering\\s+av\\s+faktura|ursprunglig\\s+faktura|krediterar\\s+faktura')],
  invoiceDate: [L('fakturadatum|fakturadag|invoice\\s?date'), L('köpdatum|datum')],
  dueDate: [L('förfallodatum|förfallodag|förfaller|betalas\\s+senast|sista\\s+betalningsdag|due\\s?date')],
  total: [L('att\\s+betala|summa\\s+att\\s+betala|totalt\\s+att\\s+betala'), L('totalt\\s+inkl\\.?\\s*moms|summa\\s+inkl\\.?\\s*moms|att\\s+erhålla'), L('totalt|total|summa')],
  net: [L('netto|summa\\s+exkl\\.?\\s*moms|belopp\\s+exkl\\.?\\s*moms|totalt\\s+exkl\\.?\\s*moms|exkl\\.?\\s*moms')],
  vat: [/(?<![\p{L}])(?<!(?:exkl|inkl)\.?\s{0,2})(?:moms|mervärdesskatt)(?!reg|registr|\s*nr)(?![\p{L}])/iu],
  bankgiro: [L('bankgiro(?:nummer|nr)?|bg(?:-?nr)?')],
  ocr: [L('ocr(?:-?nummer|-?nr)?|referensnummer\\s*\\(ocr\\)')],
};
const NOT_TOTAL = /exkl|moms\s*\d|netto/i;

const amountX: Extractor = (t) => {
  const m = AMOUNT_RE.exec(t);
  if (!m) return null;
  const v = parseAmount(m[0]);
  return v == null ? null : { value: String(v), start: m.index, length: m[0].length };
};
const dateX: Extractor = (t) => {
  const m = DATE_RE.exec(t);
  const v = m && parseDate(m[0]);
  return v ? { value: v, start: m!.index, length: m![0].length } : null;
};
const invoiceNoX: Extractor = (t) => {
  const m = /^\s*[:.#]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{0,24})/.exec(t);
  if (!m || !/\d/.test(m[1]!)) return null;
  return { value: m[1]!, start: m[0].length - m[1]!.length, length: m[1]!.length };
};
const bankgiroX: Extractor = (t) => {
  const m = /(?<!\d)\d{3,4}-\d{4}(?!\d)/.exec(t);
  const v = m && normBankgiro(m[0]);
  return v ? { value: v, start: m!.index, length: m![0].length } : null;
};
const ocrX: Extractor = (t) => {
  const m = /^\s*[:.]?\s*(\d[\d ]{1,30}\d)(?![\d,.])/.exec(t);
  if (!m) return null;
  return { value: m[1]!.replace(/\s/g, ''), start: m[0].length - m[1]!.length, length: m[1]!.length };
};

function sameLineRight(layer: TextLayer, s: Segment): Segment[] {
  return layer.segments
    .filter((x) => x.page === s.page && x !== s && Math.abs(x.bbox[3] - s.bbox[3]) < 3 && x.bbox[0] >= s.bbox[2] - 1)
    .sort((a, b) => a.bbox[0] - b.bbox[0]);
}
function below(layer: TextLayer, s: Segment): Segment[] {
  return layer.segments
    .filter((x) => x.page === s.page && x !== s && x.bbox[1] >= s.bbox[3] - 1 && x.bbox[1] - s.bbox[3] < 2.5 * s.size && x.bbox[0] < s.bbox[2] + 20 && x.bbox[2] > s.bbox[0] - 20)
    .sort((a, b) => a.bbox[1] - b.bbox[1] || Math.abs(a.bbox[0] - s.bbox[0]) - Math.abs(b.bbox[0] - s.bbox[0]));
}

interface LabeledHit extends Candidate { labelText: string; labelMatch: string; segment: Segment }

/** Söker värdet efter etiketten: i samma textbit, till höger på samma rad, eller direkt under. */
function findLabeled(layer: TextLayer, labels: RegExp[], x: Extractor, opts: { reject?: RegExp; all?: boolean } = {}): LabeledHit[] {
  const hits: LabeledHit[] = [];
  for (const re of labels) {
    for (const s of layer.segments) {
      const m = re.exec(s.text);
      if (!m) continue;
      if (opts.reject?.test(s.text.slice(m.index, m.index + m[0].length + 12))) continue;
      const restStart = m.index + m[0].length;
      const tries: Array<[Segment, number, string]> = [[s, restStart, s.text.slice(restStart)]];
      const right = sameLineRight(layer, s)[0];
      if (right) tries.push([right, 0, right.text]);
      for (const b of below(layer, s).slice(0, 1)) tries.push([b, 0, b.text]);
      for (const [seg, offset, text] of tries) {
        // Ett annat värde med egen etikett emellan ska inte läsas som vårt.
        if (seg !== s && Object.values(LABELS).flat().some((r) => r.exec(text)?.index === 0)) continue;
        const h = x(text);
        if (!h) continue;
        const bbox: BBox = subBox(seg, offset + h.start, h.length);
        hits.push({ value: h.value, page: seg.page, bbox, sourceText: seg === s ? s.text : `${s.text} … ${seg.text}`, confidence: SURE, labelText: s.text, labelMatch: m[0], segment: s });
        break;
      }
      if (hits.length && !opts.all) return hits;
    }
    if (hits.length) return hits;
  }
  return hits;
}

const LEGAL_FORM = /\b(AB|Aktiebolag|HB|KB|Handelsbolag|Kommanditbolag|ek\.\s?för\.?|Ekonomisk förening)\b/;

function classify(layer: TextLayer): { docType: DocType | null; note?: string } {
  const p1 = layer.segments.filter((s) => s.page === 1);
  if (!p1.length) return { docType: null };
  const sizes = p1.map((s) => s.size).sort((a, b) => a - b);
  const median = sizes[Math.floor(sizes.length / 2)]!;
  const titles = p1.filter((s) => s.size >= median * 1.25).map((s) => s.text).join(' \n ');
  const all = layer.segments.map((s) => s.text).join(' \n ');
  const KEYS: Array<[DocType, RegExp]> = [
    ['credit_note', L('kreditfaktura|kreditnota|credit\\s?note')],
    ['reminder', L('betalningspåminnelse|påminnelse|inkassokrav')],
    ['statement', L('kontoutdrag|saldobesked|reskontrautdrag')],
    ['receipt', L('kvitto|kassakvitto|kortköp')],
    ['contract', L('avtal|offert|orderbekräftelse')],
    ['supplier_invoice', L('faktura|invoice')],
  ];
  for (const [t, re] of KEYS) if (re.test(titles)) return { docType: t };
  // Ingen rubrik hittades. "Påminnelse" och "avtal" står ofta i villkorstext, så de räknas bara i rubriker.
  for (const [t, re] of KEYS) if (t !== 'reminder' && t !== 'contract' && re.test(all)) return { docType: t, note: 'Dokumenttyp hittad i brödtext, inte i rubrik' };
  return { docType: null };
}

/** Org.nr med etikett, eller momsregistreringsnummer SE…01. Köparen känns igen på klientens org.nr eller etiketten. */
function orgnrs(layer: TextLayer, clientOrgnr?: string) {
  const out: Array<Candidate & { role: 'supplier' | 'buyer' }> = [];
  const re = /SE\s?\d{10}\s?01|(?<!\d)\d{6}-?\d{4}(?!\d)/g;
  for (const s of layer.segments) {
    const left = layer.segments.filter((x) => x.page === s.page && Math.abs(x.bbox[3] - s.bbox[3]) < 3 && x.bbox[2] <= s.bbox[0] + 1).sort((a, b) => b.bbox[2] - a.bbox[2])[0];
    const above = layer.segments.filter((x) => x.page === s.page && x.bbox[3] <= s.bbox[1] + 1 && s.bbox[1] - x.bbox[3] < 2.5 * s.size && x.bbox[0] < s.bbox[2] && x.bbox[2] > s.bbox[0]).sort((a, b) => b.bbox[3] - a.bbox[3])[0];
    for (const m of s.text.matchAll(re)) {
      const before = s.text.slice(0, m.index);
      const ctx = `${left?.text ?? ''} ${above?.text ?? ''} ${before}`;
      const isVat = /^SE/i.test(m[0]);
      if (!isVat && !/org|momsreg|vat|corporate/i.test(ctx)) continue;
      const o = normOrgnr(m[0]);
      if (!o) continue;
      const own = /(?<![\p{L}])(ert|er|kundens|kund|köparens|köpare|beställare)(?![\p{L}])/iu.test(`${before} ${left?.text ?? ''}`);
      const isClient = clientOrgnr && o.replace(/\D/g, '') === clientOrgnr.replace(/\D/g, '');
      out.push({
        // Momsreg.nr tillhör alltid den som utfärdat fakturan, även när det är klienten själv (kundfaktura).
        role: own ? 'buyer' : isVat ? 'supplier' : isClient ? 'buyer' : 'supplier', value: o, page: s.page, bbox: subBox(s, m.index!, m[0].length), sourceText: s.text,
        confidence: isClient || orgnrValid(o) ? SURE : 0.5,
      });
    }
  }
  return out;
}

export function parseWithRules(layer: TextLayer, opts: { clientOrgnr?: string } = {}): MethodResult {
  const fields: Partial<Record<FieldName, Candidate>> = {};
  const notes: string[] = [];
  const pick = (name: FieldName, h: Candidate | undefined) => { if (h) fields[name] = { value: h.value, page: h.page, bbox: h.bbox, sourceText: h.sourceText, confidence: h.confidence }; };

  const { docType, note } = classify(layer);
  if (note) notes.push(note);

  pick('invoiceNo', findLabeled(layer, LABELS.invoiceNo, invoiceNoX)[0]);
  pick('creditForInvoiceNo', findLabeled(layer, LABELS.creditFor, invoiceNoX)[0]);
  pick('invoiceDate', findLabeled(layer, LABELS.invoiceDate, dateX)[0]);
  pick('dueDate', findLabeled(layer, LABELS.dueDate, dateX)[0]);
  pick('totalOre', findLabeled(layer, LABELS.total, amountX, { reject: NOT_TOTAL })[0]);
  pick('netOre', findLabeled(layer, LABELS.net, amountX)[0]);

  // Moms kan stå på flera rader (25 %, 12 %, 6 %).
  const vats = findLabeled(layer, LABELS.vat, amountX, { all: true });
  const rates = new Set<number>();
  const vatByRate = new Map<string, LabeledHit>();
  for (const v of vats) {
    const rm = /(\d{1,2}(?:[.,]\d{1,2})?)\s*%/.exec(v.labelText);
    const rate = rm ? Number(rm[1]!.replace(',', '.')) : null;
    if (rate != null) rates.add(rate);
    const key = rate == null ? `?${v.value}` : String(rate);
    if (!vatByRate.has(key)) vatByRate.set(key, v);
  }
  const distinct = [...vatByRate.values()];
  if (distinct.length === 1) pick('vatOre', distinct[0]);
  else if (distinct.length > 1) {
    const sum = distinct.reduce((n, v) => n + Number(v.value), 0);
    fields.vatOre = { value: String(sum), page: distinct[0]!.page, bbox: distinct[0]!.bbox, sourceText: distinct.map((v) => v.sourceText).join(' | '), confidence: 0.85 };
    notes.push('Flera momsrader, summerade');
  }
  if (rates.size) fields.vatRates = { value: [...rates].sort((a, b) => b - a).join(','), page: distinct[0]?.page, bbox: distinct[0]?.bbox, sourceText: distinct[0]?.labelText, confidence: SURE };

  const bg = findLabeled(layer, LABELS.bankgiro, bankgiroX)[0];
  if (bg) {
    if (!bankgiroValid(bg.value)) { bg.confidence = 0.5; notes.push(`Bankgiro ${bg.value} har fel kontrollsiffra`); }
    pick('bankgiro', bg);
  }
  pick('ocr', findLabeled(layer, LABELS.ocr, ocrX)[0]);

  const orgs = orgnrs(layer, opts.clientOrgnr);
  const sup = [...new Map(orgs.filter((o) => o.role === 'supplier').map((o) => [o.value, o])).values()];
  const buy = orgs.find((o) => o.role === 'buyer');
  if (sup.length === 1) {
    if (sup[0]!.confidence < SURE) notes.push(`Org.nr ${sup[0]!.value} har fel kontrollsiffra`);
    pick('supplierOrgnr', sup[0]);
  } else if (sup.length > 1) {
    notes.push(`Flera möjliga säljare: ${sup.map((s) => s.value).join(', ')}`);
    pick('supplierOrgnr', { ...sup[0]!, confidence: 0.5 });
  }
  pick('buyerOrgnr', buy);

  // Säljarens namn: företagsnamn på samma rad som org.nr, annars största texten på sidan 1 med bolagsform.
  const supSeg = sup[0] && layer.segments.find((s) => s.page === sup[0]!.page && s.text === sup[0]!.sourceText);
  const sameLine = supSeg ? layer.lines.find((l) => l.segments.includes(supSeg))?.segments.find((s) => LEGAL_FORM.test(s.text)) : undefined;
  const p1 = layer.segments.filter((s) => s.page === 1 && LEGAL_FORM.test(s.text)).sort((a, b) => b.size - a.size);
  const nameSeg = sameLine ?? p1[0];
  if (nameSeg) {
    const m = new RegExp(`^(.*?${LEGAL_FORM.source})`).exec(nameSeg.text);
    const name = (m?.[1] ?? nameSeg.text).replace(/^(org\.?\s*nr|säljare|leverantör)\s*:?\s*/i, '').trim();
    fields.supplierName = { value: name, page: nameSeg.page, bbox: subBox(nameSeg, nameSeg.text.indexOf(name), name.length), sourceText: nameSeg.text, confidence: 0.85 };
  }

  const text = layer.segments.map((s) => s.text).join(' ');
  const cur = /\b(EUR|USD|GBP|NOK|DKK)\b|€|\$/.exec(text);
  if (cur) fields.currency = { value: cur[1] ?? (cur[0] === '€' ? 'EUR' : 'USD'), confidence: 0.9 };
  else fields.currency = { value: 'SEK', confidence: /\b(kr|SEK)\b/i.test(text) ? SURE : 0.85 };

  return { method: RULES_METHOD, docType, fields, notes };
}
